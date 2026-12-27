/**
 * The MCP conformance CONTRACT (D14.2): the data the standing gate runs on.
 *
 * `conformance.test.mjs` holds the RULES and drives them off the registry, so a verb appended to
 * `ACTIONS` next month is held to every rule without anyone editing the harness. This file holds the
 * two things a rule cannot derive on its own:
 *
 *   1. `SCENARIOS`, one valid call per WRITE verb, because "call this verb twice and prove the
 *      ledger moved once" needs a genuinely valid input and no machine can invent one. A write verb
 *      with no scenario here makes the gate FAIL: that is the whole point, because it is the one
 *      moment a human is forced to say how the new verb is exercised.
 *   2. `IDEMPOTENCY_KEY_EXEMPT`, the only escape hatch in the gate. It is an explicit per-verb list
 *      with a written reason, so an exemption is a conscious edit in a reviewed diff and never a
 *      silent skip.
 *
 * Everything here runs offline against a fresh in-memory store.
 */

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { buildQrrReference } from '../../dist/core/payments/reference.js';
import { registerRuntime } from '../../dist/core/voice/index.js';
import { freshDeps, mintWorkspace, manualPost, recordingRelay } from './support.mjs';
import { makeMaildirStore, rfc822 } from '../mail/fixtures.mjs';
import { stubAdapter, stubManifest, outboundCorpus } from '../voice/fixtures.mjs';
import { shopifyDouble, STORE as SHOP_STORE, CLIENT_ID as SHOP_CLIENT_ID, CLIENT_SECRET as SHOP_CLIENT_SECRET } from '../shop/shopify-double.mjs';
import { redeemShopPaste } from '../../dist/core/shop/verbs.js';
import { makeContext } from '../../dist/core/context.js';
import { POSTING_EVENTS } from '../../dist/core/ledger/postingRules/door.js';
import { recordPromotion } from '../payroll/promotions-support.mjs';

/** A real BAZG "Devisenkurse (Verkauf)" payload, captured verbatim. See `test/fx/bazg-feed.test.mjs`. */
const BAZG_DAILY_PAYLOAD = readFileSync(
  new URL('../fx/fixtures/bazg-xmldaily-20260724.xml', import.meta.url),
  'utf8',
);

/**
 * Every temp directory this module creates lives under ONE parent per test process, removed when
 * the process exits. `fixture()` runs once per scenario (thousands per gate run) and used to leave
 * two `till-conformance-*` / `till-conf-backup-*` directories each in the system temp folder: 788k of
 * them had piled up by 25.09.2026 and filled the disk until the gate itself failed with ENOSPC. A
 * crashed process now leaves one directory, not thousands.
 */

const RUN_TMP = mkdtempSync(join(tmpdir(), 'till-conf-run-'));
process.on('exit', () => {
  try {
    rmSync(RUN_TMP, { recursive: true, force: true });
  } catch {
    // best effort: the exit hook must never mask the test result
  }
});

/** A fresh temp directory for one scenario, inside this process's `RUN_TMP`. */
export function scenarioTmp(prefix) {
  return mkdtempSync(join(RUN_TMP, prefix));
}

/**
 * A fresh, deterministic world for ONE scenario: its own in-memory store, its own workspace, and a
 * `call` helper that dispatches through the registry with `workspaceId` already bound. Every
 * scenario gets its own, so no scenario can be influenced by another's writes.
 */
/**
 * D237 (kr-ven-iban-approve): an IBAN set by a governed seat is only a proposal and a run refuses it, so the
 * scenarios that need a payable supplier set the IBAN as a PERSON (the Studio seat), the way a person would.
 */
function personCall(fx, name, input) {
  return getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
}

export function fixture() {
  const deps = freshDeps();
  // G08 writes files, not rows. Point it at a temp directory so the gate never touches the
  // developer's real ~/.till, which is the whole reason the support dir is injectable.
  deps.supportDir = scenarioTmp('support-');
  // G04 writes artifact bundles to disk, not rows. Point it at a temp directory for the same reason.
  deps.backupDir = scenarioTmp('backup-');
  const { workspaceId, accId } = mintWorkspace(deps);
  const call = (name, input) => getAction(name).run(seatFor({ deps }, name), { workspaceId, ...input });
  return { deps, workspaceId, accId, call };
}

/**
 * The verbs whose write goes through `applyAccessChange`: the judge refuses a governed seat (the fixture's own
 * `agent`) on every one of them, an unprovisioned book included (the one Selbstbindungs-Riegel, step 2). A scenario
 * sets them up, and a suite runs them, as the local person: the Studio seat. The face-parity check keeps the
 * fixture's own seat on all three faces, so it compares like with like.
 */
export const PERSON_SEAT_VERBS = new Set([
  // O01 §2d: only a person starts or stops the install of a repair; a governed seat is refused person_only.
  'repair_install_start',
  'repair_install_cancel',
  // Lohn L2 (D282): a shadow-realm write is a person's act; a governed seat is refused person_only on every face.
  'payroll_wagetype_set',
  'payroll_wagetype_retire',
  'payroll_statutory_set',
  'payroll_person_pay_set',
  'payroll_insurer_set',
  'payroll_year_open',
  'payroll_run_create',
  'payroll_run_calculate',
  'payroll_run_review',
  'payroll_run_release',
  'payroll_run_correct',
  'payroll_run_post',
  'payroll_run_reverse',
  'payroll_run_pay',
  'payroll_run_discard',
  'payroll_ytd_import',
  'payroll_year_choices_set',
  'invite_member',
  'set_role',
  'revoke_member',
  'set_member_suspended',
  'set_member_expiry',
  'set_role_action_rights',
  'set_role_area',
  'copy_role',
  'set_members',
  'mint_api_token',
  'revoke_api_token',
  // A restore of a book that is on this install is a copy of it (clause 5).
  'restore_backup',
  // A46 K1: a group is set up by a person in the company's own seat; the bootstrap's grants are that seat's.
  'group_set',
  'group_member_set',
  // A46 K2: the group verbs run under the seat the bootstrap granted group.managers (a person; the keys are human only).
  'group_setting_set',
  'group_grant_set',
  'group_chart_set',
  'group_account_set',
  'account_mapping_set',
  'group_rate_set',
  'ic_partner_set',
  // M01 US-M01.10 (D278.7): an instance setting is a person's act; locally the Studio seat holds the file.
  'instance_settings_set',
  'instance_settings_reset',
  // M01 R1 (US-M01.47, .48): so is an instance role.
  'instance_role_define',
  'instance_role_retire',
  'instance_role_assign',
  'instance_role_unassign',
  // D303 point 5: only the person has seen the agent's charts, removes a seen chart or resets the board; a governed
  // seat doing any of these would hide a change, so it is refused.
  'insights_marks_clear',
  'insights_chart_remove',
  'insights_board_reset',
  // turnover-2: the same acts on the Umsatz board, and putting an earlier board back.
  'turnover_marks_clear',
  'turnover_chart_remove',
  'turnover_board_reset',
  'turnover_board_restore',
  // What everyone sees first on the Umsatz page is a person's decision.
  'turnover_start_set',
  // D343: a second person agrees to a higher credit limit; an agent seat never does.
  'contacts_decide_credit_limit',
]);

/**
 * M01 clause 5 (critic M1): the instance writes run as the FILE HOLDER, named positively: the Studio seat with an
 * explicit `local_client` source and the local-file grant. A bare Studio seat is refused, correctly.
 */
export const FILE_HOLDER_VERBS = new Set([
  'instance_settings_set',
  'instance_settings_reset',
  'instance_role_define',
  'instance_role_retire',
  'instance_role_assign',
  'instance_role_unassign',
]);

/** The file holder's deps: the Studio seat with `local_client` and the local-file grant (test/instance/support.mjs). */
export function asFileHolderSeat(deps) {
  return { ...deps, actor: 'studio', identitySource: 'local_client', localFiles: { home: tmpdir() } };
}

/** The deps a call of `verb` runs under: the Studio seat for an access write, the fixture's own seat otherwise. */
export function seatFor(fx, verb) {
  if (FILE_HOLDER_VERBS.has(verb)) return asFileHolderSeat(fx.deps);
  return PERSON_SEAT_VERBS.has(verb) ? { ...fx.deps, actor: 'studio' } : fx.deps;
}

/**
 * A15's shared world: a customer with a full postal address and email, and an ISSUED CHF invoice
 * due 2026-06-01 (45 days overdue at the fixture clock), on a workspace whose creditor profile can
 * carry a QR payment part. Returns the invoice's document id.
 */
/** D04.6: one customer, one item and the customer's own price for it. */
function listPriceWorld(fx, prefix) {
  const contactId = fx.call('create_contact', { partyRole: 'customer', name: 'Muster Preis AG', idempotencyKey: `${prefix}-contact` }).contact.id;
  const itemId = fx.call('create_item', { name: 'Kabel', defaultUnitPriceMinor: 5000, idempotencyKey: `${prefix}-item` }).item.id;
  const priceListId = fx.call('price_lists_upsert', { name: 'Muster Preis AG', contactId, idempotencyKey: `${prefix}-list` }).priceList.id;
  fx.call('price_lists_set_price', { priceListId, itemId, priceMinor: 4200, validFrom: '2026-01-01', idempotencyKey: `${prefix}-price` });
  return { contactId, itemId, priceListId };
}

/** D04.4a: price rules switched on, and one draft. */
function priceRuleWorld(fx, prefix) {
  getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'items.price.rules', value: 'on', idempotencyKey: `${prefix}-on` });
  return fx.call('price_rules_draft', { name: 'Frühling', step: 'discount', kind: 'percent', valueBp: -800, whoAll: true, whatAll: true, idempotencyKey: `${prefix}-rule` }).rule;
}

function seedOverdueInvoice(fx, prefix) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  fx.call('set_creditor_profile', {
    creditorName: 'Conformance GmbH',
    address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const c = fx.call('create_contact', {
    partyRole: 'customer',
    name: 'Mahnung AG',
    address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
    email: 'buchhaltung@mahnung.example',
    idempotencyKey: `${prefix}-contact`,
  });
  const doc = fx.call('create_document', {
    type: 'invoice',
    contactId: c.contact.id,
    currency: 'CHF',
    dueDate: '2026-06-01',
    lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: `${prefix}-doc`,
  });
  fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: `${prefix}-issue` });
  return doc.document.id;
}

/** J02 US-J02.7: a branch asks the main store for 10 of 40, with the setting switched on first (off by default). */
function stockRequestInput(fx, prefix) {
  fx.call('settings_set', { key: 'stock.requests', value: 'on', idempotencyKey: `${prefix}-setting` });
  const item = fx.call('create_item', { name: 'Kerze Bienenwachs', defaultUnitPriceMinor: 1200, trackStock: true, idempotencyKey: `${prefix}-item` });
  const from = fx.call('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: `${prefix}-from` });
  const to = fx.call('stock_location_upsert', { name: 'Filiale Nord', idempotencyKey: `${prefix}-to` });
  fx.call('inventory_move', { itemId: item.item.id, locationId: from.location.id, qty: 40, movementType: 'receipt', unitCostMinor: 500, effectiveDate: '2026-03-01', idempotencyKey: `${prefix}-in` });
  return { toLocationId: to.location.id, fromLocationId: from.location.id, lines: [{ itemId: item.item.id, qty: 10 }] };
}

/** US-J02.10: a customer, bottles that travel 24 to a crate, and `out` crates on an issued invoice. */
function containerSeed(fx, p, out = 0) {
  fx.deps.actor = 'studio';
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  fx.call('settings_set', { key: 'containers.deposits', value: 'on', idempotencyKey: `${p}-on` });
  const contactId = fx.call('create_contact', { partyRole: 'customer', name: 'Gasthof Linde', idempotencyKey: `${p}-c` }).contact.id;
  const item = (name, price, extra) => fx.call('create_item', { name, defaultUnitPriceMinor: price, ...extra, idempotencyKey: `${p}-${name}` }).item.id;
  const bottle = item('Birnensaft', 150, { defaultTaxCode: 'UST81' });
  const crate = item('Harass', 1200, {});
  fx.call('container_set', { itemId: crate, holds: [{ itemId: bottle, qty: 24 }], idempotencyKey: `${p}-set` });
  if (out > 0) {
    const d = fx.call('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ itemId: crate, description: 'Harass', quantityMilli: out * 1000, unitPriceMinor: 1200, taxCode: 'none' }], idempotencyKey: `${p}-d` });
    fx.call('issue_invoice', { invoiceId: d.document.id, idempotencyKey: `${p}-i` });
  }
  return { contactId, bottle, crate };
}

/** J02 US-J02.8: 4 candles leave the store for the restaurant every Monday, with the setting switched on first (off by default). */
function stockRepeatInput(fx, prefix) {
  fx.call('settings_set', { key: 'stock.repeats', value: 'on', idempotencyKey: `${prefix}-setting` });
  const item = fx.call('create_item', { name: 'Kerze Bienenwachs', defaultUnitPriceMinor: 1200, trackStock: true, idempotencyKey: `${prefix}-item` });
  const loc = fx.call('stock_location_upsert', { name: 'Hauptlager', idempotencyKey: `${prefix}-loc` });
  fx.call('inventory_move', { itemId: item.item.id, locationId: loc.location.id, qty: 40, movementType: 'receipt', unitCostMinor: 500, effectiveDate: '2026-02-02', idempotencyKey: `${prefix}-in` });
  return { name: 'Kerzen fürs Restaurant', kind: 'issue', locationId: loc.location.id, every: 1, unit: 'week', startOn: '2026-02-09', lines: [{ itemId: item.item.id, qty: 4 }] };
}

/** D03 US-D03.43: what one agreement says, with the setting switched on first (off by default). */
function agreementInput(fx, prefix) {
  fx.call('settings_set', { key: 'sales_orders.call_off', value: 'on', idempotencyKey: `${prefix}-setting` });
  const c = fx.call('create_contact', { name: `Gasthaus ${prefix}`, partyRole: 'customer', idempotencyKey: `${prefix}-contact` });
  return { contactId: c.contact.id, lines: [{ description: 'Brennholz, Ster', quantityMilli: 10000, unitPriceMinor: 18000 }] };
}

/** M01 R1: a custom instance role, defined by the file holder. */
function instanceRole(fx, prefix) {
  const role = getAction('instance_role_define').run(asFileHolderSeat(fx.deps), { name: `Rolle ${prefix}`, rights: ['operations_read'], idempotencyKey: `${prefix}-def` });
  if (role.ok !== true) throw new Error(`instance role: ${JSON.stringify(role)}`);
  return role.roleId;
}

/** A38: one accrued-expense draft on the June period end, keyed per scenario so no two collide. */
function accrualDraft(fx, key) {
  return {
    kind: 'accrued_expense',
    periodEnd: '2026-06-30',
    amountMinor: 180000,
    contraAccount: '6500',
    description: 'Strom Juni, Rechnung im Juli',
    idempotencyKey: key,
  };
}

/** A38: one Garantie provision draft on the June period end, Dr 6800 / Cr 2330. */
function provisionDraft(fx, key) {
  return {
    reason: 'garantie',
    periodEnd: '2026-06-30',
    amountMinor: 500000,
    provisionAccount: '2330',
    expenseAccount: '6800',
    description: 'Garantiefälle Halbjahr 2026',
    idempotencyKey: key,
  };
}

/** A balanced two-line draft body, the shape `save_draft` and `post_entry` share. */
function draftLines(accId, amount = 4200) {
  return [
    { account: accId('6500'), debit: amount },
    { account: accId('1000'), credit: amount },
  ];
}

/**
 * One valid call per WRITE verb: `(fx) => input`. The returned object is the COMPLETE input the gate
 * passes to `action.run`, `workspaceId` included where the verb is a ctx verb, so a deps verb
 * (pre-workspace) simply returns an input without one.
 *
 * A scenario MAY perform setup through `fx.call` first (post an entry so it can be reversed, lock a
 * period so it can be unlocked). The gate then calls the verb under test TWICE with the identical
 * input it returned.
 */
/**
 * Seed a PENDING `agent_action` row directly. A26 has NO tool that enqueues one (the dial does, from
 * inside the write dispatch at integration), so a drafted action is seeded through the store the way a
 * complex fixture seeds any precondition. The drafting actor is `till-agent`, deliberately DIFFERENT
 * from the fixture actor (`agent`), so approving it is not a self-approve (§6b Fixed). The wrapped verb
 * is a harmless config write so the replay's own money-path proof lives in A26's unit suite, not here.
 */
/**
 * Seed a minimal `migration_plan` row directly (G10). The plan-creating verb is G09's and does not
 * exist yet: the row here is the SEAM G10's spec defines (id + workspace + status + the three facts
 * the map layer consults), seeded through the store the way `seedDraftedAction` below seeds A26's
 * inbox. When G09 lands its `migration_create_plan`, these scenarios should switch to calling it.
 */
function seedMigrationPlan(fx, id, sourceAdapter = 'csv') {
  fx.deps.store.db
    .prepare(
      `INSERT INTO migration_plan (id, workspace_id, status, source_adapter, locale_pack, data_class, created_at)
       VALUES (?, ?, 'draft', ?, 'ch', NULL, ?)`,
    )
    .run(id, fx.workspaceId, sourceAdapter, fx.deps.clock.now());
  return id;
}

function seedDraftedAction(fx, id, actionTool, payload) {
  fx.deps.store.db
    .prepare(
      `INSERT INTO agent_action
         (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at)
       VALUES (?, ?, 'till-agent', NULL, ?, ?, 'pending', ?, ?)`,
    )
    .run(id, fx.workspaceId, actionTool, JSON.stringify(payload), payload.idempotencyKey ?? null, fx.deps.clock.now());
  return id;
}

/** E02: an employee, by default with a vendor contact so its claims can be approved and reimbursed. */
function seedEmployee(fx, prefix, withContact = true) {
  const contactId = withContact
    ? fx.call('create_contact', { partyRole: 'vendor', name: 'Mitarbeiter Muster', idempotencyKey: `${prefix}-ct` }).contact.id
    : undefined;
  return fx.call('hr_employee_upsert', {
    // D240: the claimant is a linked login (`claimant`), so four-eyes can tell the approver apart.
    employee: { firstName: 'Alex', lastName: 'Muster', ahvNr: '756.1234.5678.97', employmentPct: 80, startsOn: '2026-01-01', actorRef: 'claimant', ...(contactId ? { contactId } : {}) },
    idempotencyKey: `${prefix}-emp`,
  }).employeeId;
}

/** A book switched to payroll in TILL (R-L44: the one test helper writes the switch record). */
function liveBook(fx) {
  const { db } = fx.deps.store;
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-06-01T08:00:00.000Z', 'studio')").run(fx.workspaceId);
  recordPromotion(db, fx.workspaceId, { createdAt: '2026-06-01T08:00:00.000Z' });
}

/** Q04 L4: a payroll draft of June 2026 with one invented person at 6'000.00, taken to `step`; its ids. */
function seedPayrollRun(fx, prefix, step) {
  const person = (verb, input) => {
    const res = personCall(fx, verb, { ...input, idempotencyKey: `${prefix}-${verb}` });
    if (!res.ok) throw new Error(`${verb}: ${JSON.stringify(res)}`);
    return res;
  };
  const employeeId = seedEmployee(fx, prefix, false);
  // Too young for the AHV: the run needs no office, no rate and no earlier month.
  person('payroll_profile_set', { employeeId, profile: { birthDate: '2012-03-14', sex: 'f' } });
  person('payroll_person_pay_set', { employeeId, kind: 'basis', basis: 'monthly', amountMinor: 600000, validFrom: '2026-01-01' });
  const { draftId } = person('payroll_run_create', { month: '2026-06' });
  let runId;
  for (const at of ['calculate', 'review', 'release']) {
    if (step === 'create') break;
    const done = person(`payroll_run_${at}`, { draftId });
    runId = done.runId;
    if (at === step) break;
  }
  return { employeeId, draftId, runId };
}

/**
 * E02: a SUBMITTED claim with one under-threshold CHF line, whose `created_by` is forced to a
 * distinct actor so the fixture actor (`agent`) can approve it without tripping the four-eyes
 * `self_approval` refusal, the `seedDraftedAction` shape one capability over.
 */
/**
 * E04: a real Thunderbird Maildir on disk (one inbound message, so `needs_reply` is non-empty),
 * built fresh per scenario in a temp directory. The fixture helpers are the mail suites' own.
 */
function seedMailStore(prefix) {
  const root = scenarioTmp(`${prefix}-`);
  makeMaildirStore(root, [
    {
      id: `${prefix}-1@example.org`,
      raw: rfc822({
        from: 'Klient Muster <klient@example.org>',
        to: 'praxis@example.ch',
        subject: 'Terminanfrage',
        messageId: `${prefix}-1@example.org`,
        body: 'Guten Tag, hätten Sie nächste Woche einen Termin frei?',
      }),
    },
  ]);
  return root;
}

/**
 * E05: a Maildir carrying 21 OUTBOUND messages (one over the 20-exemplar corpus floor) plus one
 * inbound, built fresh per scenario in a temp directory. The corpus builder is the voice suites'
 * own, over E04's fixture shapes.
 */
function seedVoiceMailStore(prefix) {
  const root = scenarioTmp(`${prefix}-`);
  makeMaildirStore(root, outboundCorpus(21));
  return root;
}

function seedSubmittedClaim(fx, prefix) {
  const employeeId = seedEmployee(fx, prefix);
  const claimId = fx.call('expense_claim_create', { employeeId, title: 'Reise Zürich', idempotencyKey: `${prefix}-c` }).claimId;
  fx.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: `${prefix}-l` });
  fx.call('expense_claim_submit', { claimId, idempotencyKey: `${prefix}-s` });
  fx.deps.store.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(fx.workspaceId, claimId);
  return { employeeId, claimId };
}

/** G02: install one clean plugin and return its row id, for the enable/disable/uninstall/refresh scenarios. */
function seedPlugin(fx, prefix) {
  const payload = `seed-plugin-${prefix}`;
  const sha256 = createHash('sha256').update(payload).digest('hex');
  return fx.call('install_plugin', {
    source: 'local',
    packageRef: {
      manifest: {
        name: `Seed Extension ${prefix}`,
        version: '1.0.0',
        compat_range: '^1.0.0',
        sha256,
        capabilities: [],
        permissions: { requested: [] },
      },
      payload,
    },
    idempotencyKey: `${prefix}-plg-seed`,
  }).plugin.id;
}

/**
 * A31: a Swiss QR-bill payload (SPC) with a Swico S1 billing block, as a document dropped into the
 * capture queue. The deterministic pass finds the `SPC` header in the text and lands the fields, so
 * every downstream scenario has a real capture with real proposals. `Müsterwil` carries a real umlaut to
 * exercise the UTF-8 decode.
 */
const SPC_FIXTURE = [
  'SPC', '0200', '1', 'CH4431999123000889012',
  'S', 'Lieferant GmbH', 'Musterstrasse', '1', '9998', 'Müsterwil', 'CH',
  '', '', '', '', '', '', '',
  '1081.00', 'CHF',
  '', '', '', '', '', '', '',
  'QRR', '210000000003139471430009017', 'Rechnung Nr 10201409', 'EPD',
  '//S1/10/10201409/11/190512/30/106017086/32/8.1/40/0:30',
].join('\n');

function seedCapture(fx, prefix) {
  return fx.call('capture_document', {
    contentBase64: Buffer.from(SPC_FIXTURE, 'utf8').toString('base64'),
    mime: 'application/pdf',
    filename: `${prefix}.pdf`,
    idempotencyKey: `${prefix}-cap`,
  }).captureId;
}


/** A draft of one invented line, changed once when asked (D315). */
function editedDraft(fx, key, changed) {
  const c = fx.call('create_contact', { partyRole: 'customer', name: 'Entwurf Beispiel AG', idempotencyKey: `${key}-contact` });
  const doc = fx.call('create_document', { type: 'invoice', contactId: c.contact.id, lines: [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12000 }], idempotencyKey: `${key}-seed` });
  const documentId = doc.document.id;
  const lineId = doc.lines[0].id;
  const revisionId = changed ? fx.call('document_edit', { documentId, ops: [{ op: 'line_set', lineId, fields: { description: 'Montage im Dachstock' } }], idempotencyKey: `${key}-edit` }).revisionId : null;
  return { documentId, lineId, revisionId };
}

/**
 * P00 (D229): a world with the shop module on, a person's seat, and the synthetic Shopify double behind the real
 * host port (no network). `connected: true` also connects the double's store the way a person does.
 */
function shopWorld(fx, prefix, { connected = false } = {}) {
  const double = shopifyDouble();
  fx.deps.shopChannel = double.port;
  fx.deps.actor = 'studio';
  fx.call('vat_seed_defaults', {});
  fx.call('settings_set', { key: 'shop.enabled', value: 'on', idempotencyKey: `${prefix}-on` });
  fx.call('settings_set', { key: 'shop.push.allowed', value: 'on', idempotencyKey: `${prefix}-push` });
  const itemId = fx.call('create_item', { name: 'Tasse Steingut', defaultUnitPriceMinor: 1850, defaultTaxCode: 'UST81', idempotencyKey: `${prefix}-item` }).item.id;
  let channelId = null;
  if (connected) {
    const minted = fx.call('shop_connect_shopify', { storeDomain: SHOP_STORE, idempotencyKey: `${prefix}-mint` });
    const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids, shopChannel: double.port });
    redeemShopPaste(ctx, minted.pasteToken, { clientId: SHOP_CLIENT_ID, clientSecret: SHOP_CLIENT_SECRET });
    channelId = fx.call('shop_connect_shopify', { storeDomain: SHOP_STORE, pasteToken: minted.pasteToken, idempotencyKey: `${prefix}-conn` }).channel.id;
  }
  return { double, itemId, channelId };
}

/** A43 §2a: a source with a feed on the books and one sale of a second reading that waits; the person's seat from then on. */
function secondReading(fx, tag) {
  seedSettlementFeed(fx, tag);
  pinImportBooks(fx, tag);
  fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: `${tag}-pull` });
  const held = settlementFeedDoc();
  const day = held.events.find((e) => e.kind === 'sale').day;
  const reading = '0123456789abcdef';
  // A table's events are taken only for a source with a table mapping, so the file is a second mapping's own document.
  fx.deps.store.db
    .prepare(
      "INSERT INTO settlement_reading_row (id, workspace_id, source_system, source_processor, reading, minted_id, state, kind, day, amount_minor, net_minor, vat_minor, event_json, actor, at) VALUES (?, ?, 'musterplattform', 'beispielzahl', ?, ?, 'waiting', 'sale', ?, 1250, 1250, NULL, ?, 'studio', '2026-03-31T10:00:00Z')",
    )
    .run(`stlrdg_${tag}`, fx.workspaceId, `table:${reading}`, `${tag}-file-sale`, day, JSON.stringify({ id: `${tag}-file-sale`, kind: 'sale', day, currency: 'CHF', amount: '12.50', net: '12.50', vat: null, refs: { tableReading: reading, tableIdRecipe: 'beispiel' } }));
  fx.deps.actor = 'studio';
  return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl', reading: `table:${reading}` };
}

/** A sale of a feed that carries the number of an issued invoice, so it waits for an answer. */
function numberedSale(fx, tag) {
  const { number } = fx.call('get_document', { documentId: seedOverdueInvoice(fx, tag) }).document;
  seedSettlementFeed(fx, tag);
  pinImportBooks(fx, tag);
  const settlement = settlementFeedDoc();
  const sale = settlement.events.find((e) => e.kind === 'sale');
  sale.document = { type: 'invoice', number };
  const r = fx.call('import_settlement', { settlement, idempotencyKey: `${tag}-import` });
  if (r.events.find((e) => e.id === sale.id)?.reason !== 'invoice_waits') throw new Error(`numberedSale: ${JSON.stringify(r.events)}`);
  fx.deps.actor = 'studio';
  return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl', eventIds: [sale.id] };
}

/** A second source whose sale carries the number of an order of the first, so it waits until the pair is stated. */
function pairedSale(fx, tag) {
  seedSettlementFeed(fx, tag);
  pinImportBooks(fx, tag);
  const first = settlementFeedDoc();
  first.events.find((e) => e.kind === 'sale').document = { type: 'order', number: 'B-1' };
  fx.call('import_settlement', { settlement: first, idempotencyKey: `${tag}-first` });
  const source = { system: 'Zweitplattform', processor: 'Beispielzahl' };
  const { accountId } = fx.call('create_account', { number: '1096', name: 'Durchlaufkonto Zweitplattform', type: 'asset', idempotencyKey: `${tag}-1096` });
  fx.call('set_settlement_template', { ...source, clearingAccountId: accountId, kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null } }, idempotencyKey: `${tag}-tpl2` });
  const sale = { id: 'second-sale-1', kind: 'sale', day: '2026-02-27', currency: 'CHF', amount: 42.5, net: 42.5, vat: null, document: { type: 'order', number: 'B-1' } };
  const r = fx.call('import_settlement', { settlement: { schema: 'till-settlement/v1', source, events: [sale] }, idempotencyKey: `${tag}-second` });
  if (r.events[0]?.reason !== 'pair_waits') throw new Error(`pairedSale: ${JSON.stringify(r.events)}`);
  fx.deps.actor = 'studio';
  return { workspaceId: fx.workspaceId, ...source, eventIds: [sale.id] };
}

/** A setting only a person may change, switched for a scenario. */
function personSets(fx, key, value, idempotencyKey) {
  getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key, value, reason: 'Testfall', idempotencyKey });
}

export const SCENARIOS = {
  // --- M02, the §I sync/publish contract (the two owner publish dials) --------------------------
  // Both are absolute-state toggles carrying an idempotencyKey (spec §5): they route through
  // rememberIdempotent, so the double-call test replays rather than flipping twice. `sync_publish_disable`
  // enables first so the flip 1 -> 0 is a real change and the scenario is non-vacuous.
  sync_publish_enable: (fx) => ({ workspaceId: fx.workspaceId, idempotencyKey: 'm02-enable-1' }),
  sync_publish_disable: (fx) => {
    fx.call('sync_publish_enable', { idempotencyKey: 'm02-disable-seed' });
    return { workspaceId: fx.workspaceId, idempotencyKey: 'm02-disable-1' };
  },

  // --- G04, data freedom (export / backup / restore / delete) ----------------------------------
  // Artifact bundles land in `deps.backupDir` (a temp dir set by `fixture()`), so the gate never
  // touches the developer's real ~/.till. `restore_backup` seeds its own .tillbackup and passes
  // `confirmed:true` (the P8 human gate) so the happy path actually reconstructs a workspace; the
  // double-call test then proves the same key never mints a second one.
  export_workspace: (fx) => ({ workspaceId: fx.workspaceId, idempotencyKey: 'g04-exp-1' }),
  create_backup: (fx) => ({ workspaceId: fx.workspaceId, idempotencyKey: 'g04-bkp-1' }),
  // G04 item 21: a posted booking without a receipt, so the folder holds its list and says what is missing.
  receipts_export: (fx) => {
    fx.call('post_entry', manualPost(fx.accId, 'g04-rcp-seed'));
    return { workspaceId: fx.workspaceId, from: '2026-01-01', to: '2026-12-31', idempotencyKey: 'g04-rcp-1' };
  },
  check_backup: (fx) => {
    const b = fx.call('create_backup', { idempotencyKey: 'g04-chk-seed' });
    return { workspaceId: fx.workspaceId, backupId: b.backupId, idempotencyKey: 'g04-chk-1' };
  },
  try_backup: (fx) => {
    const b = fx.call('create_backup', { idempotencyKey: 'g04-try-seed' });
    return { workspaceId: fx.workspaceId, backupId: b.backupId, idempotencyKey: 'g04-try-1' };
  },
  delete_backup: (fx) => {
    const b = fx.call('create_backup', { idempotencyKey: 'g04-del-seed' });
    // The last way back asks first (`last_way_back`): a second backup stands beside the one that goes.
    fx.call('create_backup', { idempotencyKey: 'g04-del-other' });
    return { workspaceId: fx.workspaceId, backupId: b.backupId, idempotencyKey: 'g04-del-1' };
  },
  restore_backup: (fx) => {
    const b = fx.call('create_backup', { idempotencyKey: 'g04-rb-seed' });
    return { source: b.artifactRef, newWorkspaceName: 'Restored GmbH', confirmed: true, idempotencyKey: 'g04-rb-1' };
  },

  // G04 item 18: what a restore switched off. A person's acts, so they run as the Studio seat; the row is what a restore writes
  // (`test/data/restore-agent-powers.test.mjs` drives the restore itself).
  switch_on_restored_autobook: (fx) => {
    const standardId = earnedRule(fx, 'sra');
    fx.call('grant_rule_autobook', { standardId, idempotencyKey: 'sra-grant' });
    const grantId = fx.deps.store.db.prepare('SELECT id FROM rule_autobook_grant WHERE workspace_id = ? AND standard_id = ?').pluck().get(fx.workspaceId, standardId);
    fx.call('revoke_rule_autobook', { standardId, idempotencyKey: 'sra-revoke' });
    return { workspaceId: fx.workspaceId, id: restoredPower(fx, 'autobook', grantId), idempotencyKey: 'sra-1' };
  },
  apply_restored_agent_powers: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, choices: [{ id: restoredPower(fx, 'dial', 'post') }], idempotencyKey: 'ara-1' };
  },
  leave_restored_agent_powers_off: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, ids: [restoredPower(fx, 'dial', 'post')], idempotencyKey: 'lro-1' };
  },
  reopen_restored_agent_powers: (fx) => {
    fx.deps.actor = 'studio';
    const id = restoredPower(fx, 'dial', 'post');
    fx.call('leave_restored_agent_powers_off', { ids: [id], idempotencyKey: 'rro-leave' });
    return { workspaceId: fx.workspaceId, ids: [id], idempotencyKey: 'rro-1' };
  },

  // --- N00, the environment landscape (D126, Phase A) ------------------------------------------
  // Host-level P8 writes over the tamper-evident control file, which `fixture()` isolates under
  // `deps.supportDir` (a temp dir), so the gate never touches the real ~/.till. Each passes
  // `confirmed:true` (the P8 gate) so the happy path executes, and an idempotencyKey so the
  // double-call test replays the stored SUCCESS rather than re-running. `synthetic` uses the fast
  // in-process `minimal` seed (never the heavy Seeblick child process). `env_switch` targets `develop`
  // (present from bootstrap, and non-active since main is active after bootstrap: D135), so it is a real
  // switch. `env_reset`/`env_delete` act on a freshly-created NON-active named env, because reset/delete
  // refuse the active tier (main is active after bootstrap).
  env_switch: (fx) => ({ workspaceId: fx.workspaceId, name: 'develop', confirmed: true, idempotencyKey: 'n00-switch-1' }),
  env_create: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'conf-create',
    policy: 'synthetic',
    seed: 'minimal',
    confirmed: true,
    idempotencyKey: 'n00-create-1',
  }),
  env_reset: (fx) => {
    fx.call('env_create', { name: 'conf-reset', policy: 'synthetic', seed: 'minimal', confirmed: true, idempotencyKey: 'n00-reset-seed' });
    return { workspaceId: fx.workspaceId, name: 'conf-reset', seed: 'minimal', confirmed: true, idempotencyKey: 'n00-reset-1' };
  },
  env_rename: (fx) => {
    fx.call('env_create', { name: 'conf-ren', policy: 'synthetic', seed: 'minimal', confirmed: true, idempotencyKey: 'n00-ren-seed' });
    return { workspaceId: fx.workspaceId, name: 'conf-ren', newName: 'conf-renamed', confirmed: true, idempotencyKey: 'n00-ren-1' };
  },
  env_delete: (fx) => {
    fx.call('env_create', { name: 'conf-del', policy: 'synthetic', seed: 'minimal', confirmed: true, idempotencyKey: 'n00-del-seed' });
    return { workspaceId: fx.workspaceId, name: 'conf-del', confirmed: true, idempotencyKey: 'n00-del-1' };
  },
  // env_copy (Phase B): a one-way copy between two freshly-created synthetic envs. The source is ranked
  // strictly above the target (down-only), both use the fast in-process `minimal` seed (schema only, no
  // workspaces), and neither is `main` or the active tier, so the happy path executes without touching
  // the real ledger. sanitize=raw (the default), so the secret floor still runs over an empty payload.
  // D258: a raw copy is a person's (an agent seat is refused raw_copy_needs_person), so as the Studio seat.
  env_copy: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('env_create', { name: 'conf-copy-src', policy: 'synthetic', seed: 'minimal', tierRank: 250, confirmed: true, idempotencyKey: 'n00-copy-src' });
    fx.call('env_create', { name: 'conf-copy-tgt', policy: 'synthetic', seed: 'minimal', tierRank: 40, confirmed: true, idempotencyKey: 'n00-copy-tgt' });
    return { workspaceId: fx.workspaceId, source: 'conf-copy-src', target: 'conf-copy-tgt', scope: 'instance', sanitize: 'raw', confirmed: true, idempotencyKey: 'n00-copy-1' };
  },

  // --- G08, feedback & diagnostics -------------------------------------------------------------
  prepare_feedback: (fx) => ({
    workspaceId: fx.workspaceId,
    kind: 'bug',
    subject: 'Conformance report',
    message: 'Written by the conformance gate.',
    idempotencyKey: 'fb-1',
  }),

  set_diagnostics: (fx) => ({ workspaceId: fx.workspaceId, capture: true }),

  clear_diagnostics: (fx) => ({ workspaceId: fx.workspaceId }),

  // --- A00, setup ------------------------------------------------------------------------------
  create_workspace: () => ({ name: 'Conformance GmbH', idempotencyKey: 'cw-1' }),

  bootstrap_workspace: () => ({
    description: 'Einzelfirma in Zürich, Beratung, nicht MWST-pflichtig',
    idempotencyKey: 'bw-1',
  }),

  // --- A23, multi-client workspaces ------------------------------------------------------------
  // The Treuhänder composite: exercises the whole real path (mint + KMU chart + tax-code seed +
  // VAT method + owner seating), not just the mint, so rules 8 and 10 to 12 hold all of it.
  onboard_client: () => ({
    name: 'Mandant Muster Treuhand AG',
    legalForm: 'ag',
    vatMethod: 'effektiv',
    vatAccounting: 'soll',
    idempotencyKey: 'oc-1',
  }),

  // Archiving the fixture's own workspace is the interesting direction: the double-call replays the
  // key, and the boundary's read-only guard must keep letting `archive_workspace` itself through.
  archive_workspace: (fx) => ({ workspaceId: fx.workspaceId, archived: true, idempotencyKey: 'aw-1' }),

  // --- G03, onboarding & the demo workspace ----------------------------------------------------
  // `advance_onboarding_step` is an absolute resume-pointer set (key-exempt below). The demo pair
  // drives the REAL composite: create mints and seeds a whole demo book (chart, VAT, contacts,
  // items, issued invoices) idempotently under `_system`; discard mints its OWN demo first and
  // hard-deletes it, so the double-call replays the stored result rather than refusing on a
  // vanished workspace.
  advance_onboarding_step: (fx) => ({ workspaceId: fx.workspaceId, path: 'fresh', step: 'company' }),

  // M03: the move-checklist pointer is the same absolute resume-pointer set (key-exempt below); the
  // double-call re-asserts step 1 done and keeps the original timestamp (COALESCE in the engine).
  advance_move_step: (fx) => ({ workspaceId: fx.workspaceId, direction: 'local_to_selfhost', step: 1 }),

  create_demo_workspace: () => ({ idempotencyKey: 'cdw-1' }),

  discard_demo_workspace: (fx) => {
    const demo = fx.call('create_demo_workspace', { idempotencyKey: 'ddw-demo' });
    return { workspaceId: demo.workspaceId, confirmed: true, idempotencyKey: 'ddw-1' };
  },

  set_fiscal_config: (fx) => ({ workspaceId: fx.workspaceId, legalForm: 'gmbh' }),

  set_vat_method: (fx) => ({ workspaceId: fx.workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }),

  set_creditor_profile: (fx) => ({
    workspaceId: fx.workspaceId,
    creditorName: 'Conformance GmbH',
    address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
  }),

  // D163: the workspace default Zahlungsfrist rides the same absolute set, so the scenario drives it too.
  update_company_profile: (fx) => ({ workspaceId: fx.workspaceId, legalForm: 'ag', defaultPaymentTermsDays: 30 }),

  // --- A01, accounts and cost centres ----------------------------------------------------------
  create_account: (fx) => ({
    workspaceId: fx.workspaceId,
    number: '6510',
    name: 'Porto',
    type: 'expense',
    idempotencyKey: 'ca-1',
  }),

  update_account: (fx) => ({
    workspaceId: fx.workspaceId,
    accountId: fx.accId('2450'),
    name: 'Bankdarlehen',
    fxRevaluation: 'never',
  }),

  archive_account: (fx) => ({ workspaceId: fx.workspaceId, accountId: fx.accId('6500') }),

  unarchive_account: (fx) => {
    fx.call('archive_account', { accountId: fx.accId('6500') });
    return { workspaceId: fx.workspaceId, accountId: fx.accId('6500') };
  },

  delete_account: (fx) => {
    const created = fx.call('create_account', {
      number: '6511',
      name: 'Zu löschen',
      type: 'expense',
      idempotencyKey: 'da-seed',
    });
    return { workspaceId: fx.workspaceId, accountId: created.accountId, idempotencyKey: 'da-1' };
  },

  create_cost_center: (fx) => ({
    workspaceId: fx.workspaceId,
    code: 'CC1',
    name: 'Projekt Alpin',
    idempotencyKey: 'cc-1',
  }),

  archive_cost_center: (fx) => {
    const cc = fx.call('create_cost_center', { code: 'CC2', name: 'Projekt Jura', idempotencyKey: 'acc-seed' });
    return { workspaceId: fx.workspaceId, costCenterId: cc.costCenterId };
  },

  unarchive_cost_center: (fx) => {
    const cc = fx.call('create_cost_center', { code: 'CC3', name: 'Projekt Tessin', idempotencyKey: 'ucc-seed' });
    fx.call('archive_cost_center', { costCenterId: cc.costCenterId });
    return { workspaceId: fx.workspaceId, costCenterId: cc.costCenterId };
  },

  delete_cost_center: (fx) => {
    const cc = fx.call('create_cost_center', { code: 'CC4', name: 'Projekt Wallis', idempotencyKey: 'dcc-seed' });
    return { workspaceId: fx.workspaceId, costCenterId: cc.costCenterId };
  },

  // D285 KR2 (US-A01.K31): a REAL rule. With costing.account_rules on, 6500 Büromaterial becomes required; the call
  // writes the rule and the derived switch on the one account row and no other row.
  account_axis_rule_set: (fx) => {
    fx.call('settings_set', { key: 'costing.account_rules', value: 'on', idempotencyKey: 'aar-on' });
    return { workspaceId: fx.workspaceId, accountId: fx.accId('6500'), rule: 'required' };
  },

  // D285 KR1 (US-A01.K28): a REAL link. A posted bill tagged to a project (gross 1'081.00 on 6500, the A17 figure)
  // names its expense line; the run inserts that one link row and touches no journal line. The double call proves
  // the second run inserts nothing (the replay answers the first result, and a fresh key would skip the line too).
  project_line_link: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Projekt AG', idempotencyKey: 'pll-cust' });
    const project = fx.call('project_create', { name: 'Ladenbau Bern', contactId: c.contact.id, idempotencyKey: 'pll-proj' });
    fx.call('record_expense', { ...vendorBillInput(fx, 'pll'), projectId: project.project.id });
    return { workspaceId: fx.workspaceId, idempotencyKey: 'pll-run' };
  },

  // --- A02, the money path ---------------------------------------------------------------------
  post_entry: (fx) => ({ workspaceId: fx.workspaceId, ...manualPost(fx.accId, 'pe-1') }),
  // N01 (US-N01.6): two entries in ONE call, each item ONE post_entry under its own key (the second names
  // its accounts by number, so the batch also drives the input boundary). Key-exempt: the items key
  // themselves, so the replay replays each item and posts nothing. As the Studio seat, so the items post
  // (an agent seat drafts each item, measured in test/api/n01-agent-ergonomics.test.mjs).
  post_entries: (fx) => {
    fx.deps.actor = 'studio';
    return {
      workspaceId: fx.workspaceId,
      items: [
        manualPost(fx.accId, 'pes-1'),
        { ...manualPost(fx.accId, 'pes-2', 1200), lines: [{ account: '6500', debit: 1200 }, { account: '1000', credit: 1200 }] },
      ],
    };
  },

  reverse_entry: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 're-seed'));
    return { workspaceId: fx.workspaceId, entryId: posted.entryId, idempotencyKey: 're-1' };
  },

  save_draft: (fx) => ({
    workspaceId: fx.workspaceId,
    date: '2026-03-01',
    description: 'Entwurf Büromaterial',
    lines: draftLines(fx.accId),
    idempotencyKey: 'sd-1',
  }),

  delete_draft: (fx) => {
    const draft = fx.call('save_draft', {
      date: '2026-03-01',
      lines: draftLines(fx.accId),
      idempotencyKey: 'dd-seed',
    });
    return { workspaceId: fx.workspaceId, entryId: draft.entryId, idempotencyKey: 'dd-1' };
  },

  // --- A03, periods ----------------------------------------------------------------------------
  close_month: (fx) => ({ workspaceId: fx.workspaceId, period: '2026-03', idempotencyKey: 'cm-1' }),

  reopen_month: (fx) => {
    fx.call('close_month', { period: '2026-03', idempotencyKey: 'rm-seed' });
    return { workspaceId: fx.workspaceId, period: '2026-03', idempotencyKey: 'rm-1' };
  },

  // D328: only a year that is over can be sealed, and the fixture clock is 2026-07-16. The expense gives it a result to carry.
  close_year: (fx) => {
    fx.call('post_entry', { ...manualPost(fx.accId, 'cy-seed'), date: '2025-11-03' });
    return { workspaceId: fx.workspaceId, year: '2025', idempotencyKey: 'cy-1' };
  },

  lock_period: (fx) => ({
    workspaceId: fx.workspaceId,
    period: '2026-04',
    kind: 'soft',
    idempotencyKey: 'lp-1',
  }),

  unlock_period: (fx) => {
    fx.call('lock_period', { period: '2026-04', kind: 'soft', idempotencyKey: 'up-seed' });
    return { workspaceId: fx.workspaceId, period: '2026-04', idempotencyKey: 'up-1' };
  },

  // --- A05, VAT --------------------------------------------------------------------------------
  vat_seed_defaults: (fx) => ({ workspaceId: fx.workspaceId }),

  vat_configure: (fx) => ({
    workspaceId: fx.workspaceId,
    method: 'effektiv',
    timing: 'soll',
    registered: true,
    vatNumber: 'CHE-116.281.710 MWST',
    idempotencyKey: 'vc-1',
  }),

  // US-A07.18: one `vat_filing_rhythm` row per record.
  vat_filing_rhythm_set: (fx) => {
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vfr-seed' });
    return { workspaceId: fx.workspaceId, rhythm: 'annual', validFrom: '2027-01-01', idempotencyKey: 'vfr-1' };
  },

  vat_code_upsert: (fx) => {
    // A tax code only exists on a VAT-registered workspace, so register first.
    fx.call('vat_configure', {
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      idempotencyKey: 'vcu-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      code: 'UST81X',
      kind: 'output',
      rateBp: 810,
      formLine: '303',
      label: 'Normalsatz Umsatz',
      idempotencyKey: 'vcu-1',
    };
  },

  vat_code_deactivate: (fx) => {
    fx.call('vat_configure', {
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      idempotencyKey: 'vcd-seed',
    });
    fx.call('vat_seed_defaults', {});
    return { workspaceId: fx.workspaceId, code: 'UST81' };
  },

  vat_code_reactivate: (fx) => {
    fx.call('vat_configure', {
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      idempotencyKey: 'vcr-seed',
    });
    fx.call('vat_seed_defaults', {});
    // Archive it first, so the scenario exercises the real archived -> active path.
    fx.call('vat_code_deactivate', { code: 'UST81' });
    return { workspaceId: fx.workspaceId, code: 'UST81' };
  },

  account_set_tax_default: (fx) => {
    fx.call('vat_configure', {
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      idempotencyKey: 'astd-seed',
    });
    fx.call('vat_seed_defaults', {});
    return { workspaceId: fx.workspaceId, accountId: fx.accId('6500'), taxCode: 'VST-M' };
  },

  // MWSTV Art. 88 Abs. 6 is a Saldosteuersatz simplification, so the workspace has to be ON the
  // Saldo method before the election means anything: under effektiv the verb refuses with
  // `invalid_vat_method`, which is correct behaviour and would make a useless scenario.
  vat_saldo_declaration_basis: (fx) => {
    fx.call('vat_configure', {
      method: 'saldo',
      timing: 'soll',
      registered: true,
      saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
      idempotencyKey: 'vsdb-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      taxPeriod: '2026',
      basis: 'highest_rate',
      idempotencyKey: 'vsdb-1',
    };
  },

  // --- A09, contacts and items -----------------------------------------------------------------
  create_contact: (fx) => ({
    workspaceId: fx.workspaceId,
    partyRole: 'customer',
    name: 'Kundin AG',
    idempotencyKey: 'cc-contact-1',
  }),

  update_contact: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Patch AG', idempotencyKey: 'uc-seed' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, patch: { email: 'buchhaltung@example.ch', paymentTermsDays: 0 } };
  },

  archive_contact: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Archiv AG', idempotencyKey: 'ac-seed' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id };
  },

  unarchive_contact: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Zurück AG', idempotencyKey: 'uac-seed' });
    fx.call('archive_contact', { contactId: c.contact.id });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id };
  },

  // --- C00, contacts / CRM (extends A09) -------------------------------------------------------
  // Each new write seeds its own contact through A09's create_contact and then exercises the C00 verb
  // twice under one key: the gate's whole-database comparison is what proves a replay writes nothing.

  contacts_tag: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Tag AG', idempotencyKey: 'ctag-seed' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      segments: ['newsletter', 'vip'],
      roles: ['entscheider'],
      idempotencyKey: 'ctag-1',
    };
  },

  // US-C00.H1: the replay leaves the one relation row and its one audit entry.
  contacts_set_head_office: (fx) => {
    const head = fx.call('create_contact', { partyRole: 'customer', name: 'Hauptsitz AG', idempotencyKey: 'cho-head' });
    const branch = fx.call('create_contact', { partyRole: 'customer', name: 'Filiale AG', idempotencyKey: 'cho-branch' });
    return {
      workspaceId: fx.workspaceId,
      contactId: branch.contact.id,
      headOfficeId: head.contact.id,
      headOfficePays: true,
      idempotencyKey: 'cho-1',
    };
  },

  contacts_log_activity: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Verlauf AG', idempotencyKey: 'clog-seed' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      kind: 'call',
      body: 'Erstgespräch geführt.',
      occurredAt: '2026-03-01',
      idempotencyKey: 'clog-1',
    };
  },

  contacts_merge: (fx) => {
    const source = fx.call('create_contact', { partyRole: 'customer', name: 'Doppelt AG', idempotencyKey: 'cmrg-src' });
    const target = fx.call('create_contact', { partyRole: 'customer', name: 'Original AG', idempotencyKey: 'cmrg-tgt' });
    return {
      workspaceId: fx.workspaceId,
      sourceId: source.contact.id,
      targetId: target.contact.id,
      idempotencyKey: 'cmrg-1',
    };
  },

  contacts_import: (fx) => ({
    workspaceId: fx.workspaceId,
    rows: [
      { partyRole: 'customer', name: 'Import GmbH', email: 'kontakt@import.example' },
      { partyRole: 'vendor', name: 'Lieferant AG', vatNumber: 'CHE-116.281.710 MWST' },
    ],
    idempotencyKey: 'cimp-1',
  }),

  // US-C00.40: the double call replays the memo, so one template row stands and one goes.
  contact_template_save: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Grosskunde',
    values: { paymentTermsDays: 30, paymentTermsRule: 'month_end_days', lang: 'de-CH', segments: ['Grosshandel'] },
    idempotencyKey: 'cts-1',
  }),
  contact_template_delete: (fx) => {
    const t = fx.call('contact_template_save', { name: 'Laden', values: { paymentTermsDays: 0 }, idempotencyKey: 'ctd-seed' });
    return { workspaceId: fx.workspaceId, templateId: t.template.id, idempotencyKey: 'ctd-1' };
  },

  contacts_anonymise: (fx) => {
    const c = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Zu Anonymisieren',
      email: 'privat@example.ch',
      idempotencyKey: 'canon-seed',
    });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, idempotencyKey: 'canon-1' };
  },

  // --- D343 (C00 §2d): may this customer still order. The two setters are shown opening something (a block lifted, a
  // limit raised), which is the shape the agent dial governs.
  contacts_set_standing: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Gesperrt AG', idempotencyKey: 'csst-seed' });
    fx.call('contacts_set_standing', { contactId: c.contact.id, blockScope: 'invoices', blockReason: 'Zahlt nicht', idempotencyKey: 'csst-block' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, blockScope: null, blockReason: 'Alles bezahlt', idempotencyKey: 'csst-1' };
  },

  contacts_set_credit_limit: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Limite AG', idempotencyKey: 'cscl-seed' });
    fx.call('contacts_set_credit_limit', { contactId: c.contact.id, limitMinor: 100000, idempotencyKey: 'cscl-first' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, limitMinor: 250000, reason: 'Zahlt seit Jahren pünktlich', idempotencyKey: 'cscl-1' };
  },

  contacts_decide_credit_limit: (fx) => {
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'contacts.limit_approval', value: 'by_other', idempotencyKey: 'cdcl-set' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Antrag AG', idempotencyKey: 'cdcl-seed' });
    fx.call('contacts_set_credit_limit', { contactId: c.contact.id, limitMinor: 100000, idempotencyKey: 'cdcl-first' });
    const asked = fx.call('contacts_set_credit_limit', { contactId: c.contact.id, limitMinor: 250000, idempotencyKey: 'cdcl-ask' });
    fx.deps.store.db.prepare("UPDATE contact_limit_change SET asked_by = 'user_other' WHERE id = ?").run(asked.requestId);
    return { workspaceId: fx.workspaceId, requestId: asked.requestId, decision: 'accept', idempotencyKey: 'cdcl-1' };
  },

  // --- E03, tasks & reminders. The fixture clock is 2026-07-16, so every dueAt/reminderAt below is
  // in its future (a past reminder is refused with reminder_in_past, which a scenario must not be).

  tasks_create: (fx) => {
    // The real path: an OP3-linked, recurring task, so the scenario exercises the registry check
    // and the rule parser rather than the bare-minimum insert.
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachfassen AG', idempotencyKey: 'tskc-seed' });
    return {
      workspaceId: fx.workspaceId,
      title: 'Offerte nachfassen',
      assigneeUserId: 'agent',
      dueAt: '2026-09-30',
      reminderAt: '2026-09-25T08:00:00.000Z',
      entityKind: 'contact',
      entityId: c.contact.id,
      recurrenceRule: 'FREQ=MONTHLY;INTERVAL=1',
      idempotencyKey: 'tskc-1',
    };
  },

  tasks_update: (fx) => {
    const t = fx.call('tasks_create', {
      title: 'Beleg nachreichen',
      assigneeUserId: 'agent',
      dueAt: '2026-08-15',
      idempotencyKey: 'tsku-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      taskId: t.taskId,
      patch: { dueAt: '2026-08-22', title: 'Beleg nachreichen (Frist verschoben)' },
      idempotencyKey: 'tsku-1',
    };
  },

  tasks_complete: (fx) => {
    // The composite write in full: contact-linked (so logActivity exercises the OP5 seam) AND
    // recurring (so the same idempotency key provably covers complete + log + spawn).
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Serie GmbH', idempotencyKey: 'tskd-seed-c' });
    const t = fx.call('tasks_create', {
      title: 'Monatsabschluss prüfen',
      assigneeUserId: 'agent',
      dueAt: '2026-07-31',
      entityKind: 'contact',
      entityId: c.contact.id,
      recurrenceRule: 'FREQ=MONTHLY',
      idempotencyKey: 'tskd-seed-t',
    });
    return { workspaceId: fx.workspaceId, taskId: t.taskId, logActivity: true, idempotencyKey: 'tskd-1' };
  },

  tasks_snooze: (fx) => {
    const t = fx.call('tasks_create', {
      title: 'Mahnung kontrollieren',
      assigneeUserId: 'agent',
      dueAt: '2026-08-10',
      reminderAt: '2026-08-01T08:00:00.000Z',
      idempotencyKey: 'tsks-seed',
    });
    return { workspaceId: fx.workspaceId, taskId: t.taskId, until: '2026-08-05T08:00:00.000Z', idempotencyKey: 'tsks-1' };
  },

  tasks_cancel: (fx) => {
    const t = fx.call('tasks_create', {
      title: 'Nicht mehr nötig',
      assigneeUserId: 'agent',
      idempotencyKey: 'tskx-seed',
    });
    return { workspaceId: fx.workspaceId, taskId: t.taskId, idempotencyKey: 'tskx-1' };
  },

  // --- C01, leads & deals ----------------------------------------------------------------------
  // Each write seeds its own contact through A09's create_contact; the FIRST deals_create in a
  // fixture also seeds the default pipeline, which IS the real path (a write seeds, a read never).
  // The create exercises the §H-FX capture over a real recorded EUR rate rather than the trivial
  // base-currency branch, so the frozen trio is derived exactly as production derives it.

  deals_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Funnel AG', idempotencyKey: 'dlc-seed' });
    fx.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.93', asOf: '2026-07-15', idempotencyKey: 'dlc-rate' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      title: 'Website-Relaunch',
      valueMinor: 250000,
      currency: 'EUR',
      idempotencyKey: 'dlc-1',
    };
  },

  deals_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Patch AG', idempotencyKey: 'dlu-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Wartungsvertrag', valueMinor: 80000, idempotencyKey: 'dlu-deal' });
    return {
      workspaceId: fx.workspaceId,
      dealId: d.dealId,
      patch: { valueMinor: 95000, expectedCloseOn: '2026-09-30' },
      idempotencyKey: 'dlu-1',
    };
  },

  deals_move: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Phase AG', idempotencyKey: 'dlm-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Schulung', valueMinor: 40000, idempotencyKey: 'dlm-deal' });
    // The second OPEN stage of the seeded default funnel (Qualifiziert): a real cross-column move.
    const board = fx.call('deals_list', {});
    const target = board.stages.filter((s) => s.outcome === null)[1];
    return { workspaceId: fx.workspaceId, dealId: d.dealId, stageId: target.id, idempotencyKey: 'dlm-1' };
  },

  deals_mark: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Abschluss AG', idempotencyKey: 'dlk-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Grossprojekt', valueMinor: 500000, idempotencyKey: 'dlk-deal' });
    // The lost leg, because it is the guarded one (probability pinned to 0; the lostReason is optional, D204).
    return { workspaceId: fx.workspaceId, dealId: d.dealId, status: 'lost', lostReason: 'Budget gestrichen', idempotencyKey: 'dlk-1' };
  },

  deals_log_activity: (fx) => {
    // The composite write in full: the OP5 note AND the reminder task minted through the dispatch,
    // so one idempotency key provably covers note + task together. Reminder in the fixture future.
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachfass AG', idempotencyKey: 'dla-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Pilotphase', valueMinor: 120000, idempotencyKey: 'dla-deal' });
    return {
      workspaceId: fx.workspaceId,
      dealId: d.dealId,
      kind: 'call',
      body: 'Entscheider erreicht, Rückmeldung nächste Woche.',
      reminderAt: '2026-09-01T08:00:00.000Z',
      idempotencyKey: 'dla-1',
    };
  },

  deals_to_quote: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Offerte AG', idempotencyKey: 'dlq-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Umbau Empfang', valueMinor: 350000, idempotencyKey: 'dlq-deal' });
    return { workspaceId: fx.workspaceId, dealId: d.dealId, idempotencyKey: 'dlq-1' };
  },

  // D235 W3 (US-C01.11): archive, unarchive and copy a deal seeded through its own verbs.
  deals_archive: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Archiv AG', idempotencyKey: 'dlar-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Alter Deal', valueMinor: 10000, idempotencyKey: 'dlar-deal' });
    return { workspaceId: fx.workspaceId, dealId: d.dealId, idempotencyKey: 'dlar-1' };
  },

  deals_unarchive: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Zurück AG', idempotencyKey: 'dlun-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Wieder da', valueMinor: 10000, idempotencyKey: 'dlun-deal' });
    fx.call('deals_archive', { dealId: d.dealId, idempotencyKey: 'dlun-arch' });
    return { workspaceId: fx.workspaceId, dealId: d.dealId, idempotencyKey: 'dlun-1' };
  },

  deals_duplicate: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Kopie AG', idempotencyKey: 'dldu-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Vorlage', valueMinor: 25000, idempotencyKey: 'dldu-deal' });
    return { workspaceId: fx.workspaceId, dealId: d.dealId, idempotencyKey: 'dldu-1' };
  },

  // D235 W5 (US-C01.11, .19): delete and merge, each switched on by its own setting first (default off).
  deals_delete: (fx) => {
    fx.call('settings_set', { key: 'deals.allow_delete', value: 'on', idempotencyKey: 'dldel-set' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Irrtum AG', idempotencyKey: 'dldel-seed' });
    const d = fx.call('deals_create', { contactId: c.contact.id, title: 'Versehen', valueMinor: 1000, idempotencyKey: 'dldel-deal' });
    return { workspaceId: fx.workspaceId, dealId: d.dealId, idempotencyKey: 'dldel-1' };
  },

  deals_merge: (fx) => {
    fx.call('settings_set', { key: 'deals.allow_merge', value: 'on', idempotencyKey: 'dlmg-set' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Doppel AG', idempotencyKey: 'dlmg-seed' });
    const a = fx.call('deals_create', { contactId: c.contact.id, title: 'Umbau', valueMinor: 30000, idempotencyKey: 'dlmg-a' });
    const b = fx.call('deals_create', { contactId: c.contact.id, title: 'Umbau (doppelt)', valueMinor: 30000, idempotencyKey: 'dlmg-b' });
    return { workspaceId: fx.workspaceId, survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt erfasst', idempotencyKey: 'dlmg-1' };
  },

  // --- C02, quotes / proposals -----------------------------------------------------------------
  // Each write seeds its own contact and, where the verb needs a prior state, the quote (and its
  // send/accept) through the real verbs, so the double-call test proves H-IDEMPOTENT on the actual
  // path. A quote posts nothing, so none of these needs VAT or a creditor profile.
  quotes_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Offerte AG', idempotencyKey: 'qc-seed' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      validUntil: '2027-01-31',
      lines: [{ description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000 }],
      idempotencyKey: 'qc-1',
    };
  },

  quotes_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Entwurf AG', idempotencyKey: 'qu-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, lines: [{ description: 'Position', unitPriceMinor: 8000 }], idempotencyKey: 'qu-quote' });
    return {
      workspaceId: fx.workspaceId,
      quoteId: q.document.id,
      patch: { validUntil: '2027-03-31', lines: [{ description: 'Neue Position', unitPriceMinor: 9500 }] },
      idempotencyKey: 'qu-1',
    };
  },

  quotes_send: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Versand AG', idempotencyKey: 'qs-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'qs-quote' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, idempotencyKey: 'qs-1' };
  },

  quotes_accept: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Annahme AG', idempotencyKey: 'qa-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'qa-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'qa-send' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, actor: 'Kundin Muster', idempotencyKey: 'qa-1' };
  },

  quotes_decline: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Absage AG', idempotencyKey: 'qd-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'qd-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'qd-send' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, declineReason: 'Budget verschoben', idempotencyKey: 'qd-1' };
  },

  quotes_expire_sweep: (fx) => ({ workspaceId: fx.workspaceId, idempotencyKey: 'qx-1' }),

  quotes_revise: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Revision AG', idempotencyKey: 'qr-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'qr-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'qr-send' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, idempotencyKey: 'qr-1' };
  },

  quotes_convert: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Umwandlung AG', idempotencyKey: 'qcv-seed' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'qcv-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'qcv-send' });
    fx.call('quotes_accept', { quoteId: q.document.id, actor: 'Kundin', idempotencyKey: 'qcv-accept' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, to: 'invoice', idempotencyKey: 'qcv-1' };
  },

  // --- D03, sales orders & delivery notes ------------------------------------------------------
  // Each write seeds its own state through D03's (and A09/C02/D01's) own verbs, so rules 8 and 10 to
  // 12 exercise the real path. The stock verbs lean on `stockSeed` (item + location + one receipt).
  sales_order_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Auftrag AG', idempotencyKey: 'soc-contact' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      lines: [{ description: 'Montage vor Ort', quantityMilli: 1000, unitPriceMinor: 12000 }],
      idempotencyKey: 'soc-1',
    };
  },

  sales_order_from_quote: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Offerte-Auftrag AG', idempotencyKey: 'sofq-contact' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'sofq-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'sofq-send' });
    fx.call('quotes_accept', { quoteId: q.document.id, actor: 'Kundin', idempotencyKey: 'sofq-accept' });
    return { workspaceId: fx.workspaceId, quoteId: q.document.id, idempotencyKey: 'sofq-1' };
  },

  sales_order_confirm: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Bestaetigen AG', idempotencyKey: 'socf-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Dienstleistung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'socf-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, idempotencyKey: 'socf-1' };
  },

  sales_order_unconfirm: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Rückgängig AG', idempotencyKey: 'souc-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Dienstleistung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'souc-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'souc-confirm' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, idempotencyKey: 'souc-1' };
  },

  sales_order_cancel: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Storno AG', idempotencyKey: 'socx-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Position', quantityMilli: 1000, unitPriceMinor: 5000 }], idempotencyKey: 'socx-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, idempotencyKey: 'socx-1' };
  },

  sales_order_invoice: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Faktura AG', idempotencyKey: 'soiv-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 2000, unitPriceMinor: 15000 }], idempotencyKey: 'soiv-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'soiv-confirm' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, actor: 'Sachbearbeiterin', idempotencyKey: 'soiv-1' };
  },

  delivery_note_create: (fx) => {
    const s = stockSeed(fx, 'dnc');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000 }], idempotencyKey: 'dnc-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dnc-confirm' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'dnc-1' };
  },

  delivery_note_issue: (fx) => {
    const s = stockSeed(fx, 'dni');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000 }], idempotencyKey: 'dni-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dni-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'dni-note' });
    return { workspaceId: fx.workspaceId, deliveryNoteId: n.deliveryNote.id, actor: 'Lageristin', idempotencyKey: 'dni-1' };
  },

  delivery_note_render: (fx) => {
    const s = stockSeed(fx, 'dnr');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000 }], idempotencyKey: 'dnr-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dnr-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'dnr-note' });
    fx.call('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'dnr-issue' });
    return { workspaceId: fx.workspaceId, deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'dnr-1' };
  },

  // D235 W1: the order correction and delivery reversal verbs.
  sales_order_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Korrektur AG', idempotencyKey: 'sou-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sou-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, customerReference: 'PO-4711', notes: 'Rampe 2', idempotencyKey: 'sou-1' };
  },

  sales_order_close_remainder: (fx) => {
    const s = stockSeed(fx, 'socr');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000 }], idempotencyKey: 'socr-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'socr-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, lines: [{ soLineId: o.lines[0].id, qty: 1000 }], idempotencyKey: 'socr-note' });
    fx.call('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'socr-issue' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, reason: 'Lieferengpass', idempotencyKey: 'socr-1' };
  },

  // D235 W4 (US-D03.35): hold and release, under sales_orders.allow_hold = on.
  sales_order_hold: (fx) => {
    // A money key a person sets (human_only): the scenario's own seat is the agent.
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'sales_orders.allow_hold', value: 'on', idempotencyKey: 'soh-set' });
    const o = fx.call('sales_order_create', { lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'soh-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, reason: 'Kunde prüft die Bonität', idempotencyKey: 'soh-1' };
  },

  delivery_note_notify: (fx) => {
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: 'dnn-set' });
    const s = stockSeed(fx, 'dnn');
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Paket AG', email: 'lager@paket.example', idempotencyKey: 'dnn-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ itemId: s.itemId, quantityMilli: 1000, unitPriceMinor: 5000 }], idempotencyKey: 'dnn-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dnn-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, carrier: 'Post', trackingNumber: '99.00.1', idempotencyKey: 'dnn-note' });
    fx.call('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'dnn-issue' });
    fx.deps.emailRelay = recordingRelay();
    return { workspaceId: fx.workspaceId, deliveryNoteId: n.deliveryNote.id, confirmed: true, idempotencyKey: 'dnn-1' };
  },

  sales_order_release: (fx) => {
    // A money key a person sets (human_only): the scenario's own seat is the agent.
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'sales_orders.allow_hold', value: 'on', idempotencyKey: 'sor-set' });
    const o = fx.call('sales_order_create', { lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sor-order' });
    fx.call('sales_order_hold', { salesOrderId: o.salesOrder.id, reason: 'Kunde prüft die Bonität', idempotencyKey: 'sor-hold' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, reason: 'Zahlung eingegangen', idempotencyKey: 'sor-1' };
  },

  delivery_note_reverse: (fx) => {
    const s = stockSeed(fx, 'dnrv');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 5000 }], idempotencyKey: 'dnrv-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dnrv-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'dnrv-note' });
    fx.call('delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, idempotencyKey: 'dnrv-issue' });
    return { workspaceId: fx.workspaceId, deliveryNoteId: n.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: 'dnrv-1' };
  },

  delivery_note_set_shipping: (fx) => {
    const s = stockSeed(fx, 'dns');
    const o = fx.call('sales_order_create', { lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 5000 }], idempotencyKey: 'dns-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'dns-confirm' });
    const n = fx.call('delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'dns-note' });
    return { workspaceId: fx.workspaceId, deliveryNoteId: n.deliveryNote.id, carrier: 'Velokurier', idempotencyKey: 'dns-1' };
  },
  // D349 (US-D03.37): the days alone, on an order that is out already.
  sales_order_set_dates: (fx) => {
    fx.call('settings_set', { key: 'sales_orders.wanted_date', value: 'on', idempotencyKey: 'sods-setting' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Termin AG', idempotencyKey: 'sods-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sods-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, wantedOn: '2026-08-03', expectedOn: '2026-08-10', idempotencyKey: 'sods-1' };
  },
  // US-J01.20: a lot named for a line of a confirmed order; nothing leaves.
  sales_order_reserve_lots: (fx) => {
    const item = fx.call('create_item', { name: 'Salbe R', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'sorl-item' }).item.id;
    fx.call('item_set_tracking_mode', { itemId: item, mode: 'lot', idempotencyKey: 'sorl-mode' });
    const lotId = fx.call('lot_create', { itemId: item, number: 'L-R-001', expiryDate: '2028-01-01', idempotencyKey: 'sorl-lot' }).lot.id;
    const { location } = fx.call('stock_location_upsert', { name: 'Lager R', idempotencyKey: 'sorl-loc' });
    fx.call('inventory_move', { itemId: item, locationId: location.id, qty: 5, movementType: 'receipt', unitCostMinor: 700, lotId, effectiveDate: '2026-01-05', idempotencyKey: 'sorl-in' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Chargen AG', idempotencyKey: 'sorl-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ itemId: item, quantityMilli: 3000, unitPriceMinor: 1000 }], idempotencyKey: 'sorl-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'sorl-confirm' });
    return { workspaceId: fx.workspaceId, soLineId: o.lines[0].id, lots: [{ lotId, qty: 2 }], idempotencyKey: 'sorl-1' };
  },
  sales_order_duplicate: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Kopie AG', idempotencyKey: 'sodu-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sodu-order' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, idempotencyKey: 'sodu-1' };
  },

  // D235 W2 (US-D03.30): the Auftragsbestätigung, filed once per content and mailed through Verkauf's send.
  sales_order_render: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Bestätigung AG', idempotencyKey: 'sore-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sore-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'sore-confirm' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, idempotencyKey: 'sore-1' };
  },

  sales_order_send: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Versand Auftrag AG', email: 'einkauf@versand-auftrag.example', idempotencyKey: 'sose-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'sose-order' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'sose-confirm' });
    fx.deps.emailRelay = recordingRelay();
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, confirmed: true, idempotencyKey: 'sose-1' };
  },

  // --- D02, purchasing (PO -> goods receipt -> 3-way match, supplier prices) -------------------
  // Each write seeds its own world through D02's (and C00/D00/D01/A17's) own verbs. The gate's double
  // call proves the money-path invariants: a receipt mints ONE stock movement (not two on retry), and
  // a match consumes billed_qty exactly once. `purchasingSeed` mints a supplier, a stock-tracked item
  // and a location.
  po_upsert: (fx) => {
    const s = purchasingSeed(fx, 'pou');
    return {
      workspaceId: fx.workspaceId,
      supplierContactId: s.vendorId,
      lines: [{ itemId: s.itemId, qty: 10, unitPriceRappen: 10000 }],
      idempotencyKey: 'pou-1',
    };
  },

  po_send: (fx) => {
    const s = purchasingSeed(fx, 'pos');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 4, unitPriceRappen: 10000 }], idempotencyKey: 'pos-po' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'pos-1' };
  },

  receipt_record: (fx) => {
    const s = purchasingSeed(fx, 'rr');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 6, unitPriceRappen: 10000 }], idempotencyKey: 'rr-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'rr-send' });
    const line = fx.call('po_get', { poId: po.poId }).lines[0].id;
    return { workspaceId: fx.workspaceId, poId: po.poId, locationId: s.locationId, lines: [{ poLineId: line, qty: 4 }], actor: 'Lagerist', idempotencyKey: 'rr-1' };
  },

  match_bill: (fx) => {
    const s = purchasingSeed(fx, 'mb');
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    // PO for 10 units at net 100.00 each (net total 1'000.00), fully received.
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 10, unitPriceRappen: 10000 }], idempotencyKey: 'mb-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'mb-send' });
    const line = fx.call('po_get', { poId: po.poId }).lines[0].id;
    fx.call('receipt_record', { poId: po.poId, locationId: s.locationId, lines: [{ poLineId: line, qty: 10 }], idempotencyKey: 'mb-recv' });
    // A17 bill for the SAME supplier, gross 1'081.00 at 8.1% -> net 1'000.00, POSTED so base_net_minor exists.
    const bill = fx.call('create_vendor_bill', {
      vendorId: s.vendorId,
      billDate: '2026-03-05',
      amountMinor: 108100,
      amountIsGross: true,
      taxCode: 'VST-M',
      expenseAccountId: fx.accId('6500'),
      idempotencyKey: 'mb-bill',
    });
    fx.call('post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'mb-post' });
    return { workspaceId: fx.workspaceId, poId: po.poId, billId: bill.vendorBillId, actor: 'Treuhänderin', idempotencyKey: 'mb-1' };
  },

  // --- I04, three-way match. Each seeds a supplier + stock item + a fully received PO + a POSTED A17
  // bill through the D02/A17 verbs, then evaluates and matches. The gate's double call proves the
  // money-path invariants: a create increments po_line.billed_qty exactly once on replay, and a
  // reverse restores it without double-adjusting. -------------------------------------------------
  match_three_way_create: (fx) => {
    const b = seedThreeWayBill(fx, 'twc', 108100); // gross 1'081.00 -> net 1'000.00, exactly the PO value.
    const evaluation = fx.call('match_three_way_evaluate', { billId: b.billId }).evaluation;
    return { workspaceId: fx.workspaceId, billId: b.billId, evaluation, idempotencyKey: 'twc-1' };
  },

  match_three_way_override: (fx) => {
    // Gross 1'200.00 -> net ~1'110.00, well over the 1'000.00 PO value: an out-of-tolerance variance.
    const b = seedThreeWayBill(fx, 'two', 120000);
    const evaluation = fx.call('match_three_way_evaluate', { billId: b.billId }).evaluation;
    return { workspaceId: fx.workspaceId, billId: b.billId, evaluation, reason: 'Preisdifferenz mit Lieferant vereinbart', idempotencyKey: 'two-1' };
  },

  match_three_way_reverse: (fx) => {
    const b = seedThreeWayBill(fx, 'twr', 108100);
    const evaluation = fx.call('match_three_way_evaluate', { billId: b.billId }).evaluation;
    const match = fx.call('match_three_way_create', { billId: b.billId, evaluation, idempotencyKey: 'twr-create' });
    return { workspaceId: fx.workspaceId, matchId: match.match.id, reason: 'Falsche Bestellung zugeordnet', idempotencyKey: 'twr-1' };
  },

  // D236 Einkauf, match slice (ek-use-bill-from-po): draft the A17 bill from a fully received order. The double
  // call proves the replay drafts no second bill.
  po_bill_draft: (fx) => {
    const s = purchasingSeed(fx, 'pbd');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 4, unitPriceRappen: 2500 }], idempotencyKey: 'pbd-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'pbd-send' });
    const line = fx.call('po_get', { poId: po.poId }).lines[0].id;
    fx.call('receipt_record', { poId: po.poId, locationId: s.locationId, lines: [{ poLineId: line, qty: 4 }], idempotencyKey: 'pbd-recv' });
    return { workspaceId: fx.workspaceId, poId: po.poId, billDate: '2026-03-06', expenseAccountId: fx.accId('6500'), idempotencyKey: 'pbd-1' };
  },

  po_close_short: (fx) => {
    const s = purchasingSeed(fx, 'pcs');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 8, unitPriceRappen: 10000 }], idempotencyKey: 'pcs-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'pcs-send' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'pcs-1' };
  },

  po_cancel: (fx) => {
    const s = purchasingSeed(fx, 'pcx');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 3, unitPriceRappen: 10000 }], idempotencyKey: 'pcx-po' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'pcx-1' };
  },

  po_revise: (fx) => {
    const s = purchasingSeed(fx, 'prv');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 5, unitPriceRappen: 10000 }], idempotencyKey: 'prv-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'prv-send' });
    return { workspaceId: fx.workspaceId, poId: po.poId, reason: 'Preiskorrektur', actor: 'Einkäuferin', idempotencyKey: 'prv-1' };
  },

  supplier_price_upsert: (fx) => {
    const s = purchasingSeed(fx, 'spu');
    return { workspaceId: fx.workspaceId, supplierContactId: s.vendorId, itemId: s.itemId, priceRappen: 9500, currency: 'CHF', validFrom: '2026-01-01', leadTimeDays: 7, idempotencyKey: 'spu-1' };
  },

  // D236 Einkauf (supplier slice). The double call proves each is idempotent: one ranking, one set of price rows,
  // one set of draft orders. Both imports switch their setting on first (off by default).
  supplier_price_rank_set: (fx) => {
    const s = purchasingSeed(fx, 'sprs');
    return { workspaceId: fx.workspaceId, itemId: s.itemId, supplierContactIds: [s.vendorId], idempotencyKey: 'sprs-1' };
  },
  po_hold: (fx) => {
    const w = amendablePo(fx, 'phd');
    personSets(fx, 'purchasing.order_hold', 'send_and_receive', 'phd-set');
    return { workspaceId: fx.workspaceId, poId: w.poId, reason: 'Preis wird geklärt', actor: 'Einkäuferin', idempotencyKey: 'phd-1' };
  },

  po_release: (fx) => {
    const w = amendablePo(fx, 'prl');
    personSets(fx, 'purchasing.order_hold', 'send_and_receive', 'prl-set');
    fx.call('po_hold', { poId: w.poId, reason: 'Preis wird geklärt', idempotencyKey: 'prl-hold' });
    return { workspaceId: fx.workspaceId, poId: w.poId, note: 'Preis bestätigt', actor: 'Einkäuferin', idempotencyKey: 'prl-1' };
  },

  supplier_minimum_set: (fx) => {
    const s = purchasingSeed(fx, 'smin');
    return { workspaceId: fx.workspaceId, supplierContactId: s.vendorId, amountRappen: 25_000, currency: 'CHF', idempotencyKey: 'smin-1' };
  },
  supplier_price_import: (fx) => {
    const s = purchasingSeed(fx, 'spi');
    fx.call('settings_set', { key: 'purchasing.price_import', value: 'on', idempotencyKey: 'spi-on' });
    return {
      workspaceId: fx.workspaceId,
      csv: `Lieferant;Artikel;Preis;Gültig ab\r\n${s.vendorId};${s.itemId};95,00;2026-01-01\r\n`,
      mode: 'apply',
      idempotencyKey: 'spi-1',
    };
  },
  po_import: (fx) => {
    const s = purchasingSeed(fx, 'poi');
    fx.call('settings_set', { key: 'purchasing.po_import', value: 'on', idempotencyKey: 'poi-on' });
    return {
      workspaceId: fx.workspaceId,
      csv: `Bestellung;Lieferant;Artikel;Menge;Preis\r\nA-1;${s.vendorId};${s.itemId};4;95,00\r\n`,
      mode: 'apply',
      idempotencyKey: 'poi-1',
    };
  },

  // --- I01, Advanced Purchase Order (OP14 versioning + amendment) -------------------------------
  // Each seeds a sent PO through D02's own verbs. The gate's double call proves the OP14 invariants:
  // apply mints ONE version N+1 (not two on retry), and start creates ONE amendment per key.
  po_amendment_start: (fx) => {
    const w = amendablePo(fx, 'pas');
    return { workspaceId: fx.workspaceId, poId: w.poId, reason: 'Preisänderung', actor: 'Einkäuferin', idempotencyKey: 'pas-1' };
  },

  po_amendment_update_lines: (fx) => {
    const w = amendablePo(fx, 'paul');
    const a = fx.call('po_amendment_start', { poId: w.poId, reason: 'Mengenkorrektur', idempotencyKey: 'paul-start' });
    return { workspaceId: fx.workspaceId, amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: w.lineId, qty: 8, unitPriceRappen: 11000 }], actor: 'Einkäuferin', idempotencyKey: 'paul-1' };
  },

  po_amendment_submit: (fx) => {
    const w = startedAmendment(fx, 'pasu');
    return { workspaceId: fx.workspaceId, amendmentId: w.amendmentId, actor: 'Einkäuferin', idempotencyKey: 'pasu-1' };
  },

  po_amendment_apply: (fx) => {
    const w = startedAmendment(fx, 'paa');
    return { workspaceId: fx.workspaceId, amendmentId: w.amendmentId, actor: 'Einkäuferin', idempotencyKey: 'paa-1' };
  },

  po_amendment_cancel: (fx) => {
    const w = startedAmendment(fx, 'pac');
    return { workspaceId: fx.workspaceId, amendmentId: w.amendmentId, reason: 'Abgebrochen', actor: 'Einkäuferin', idempotencyKey: 'pac-1' };
  },

  po_amendment_reject: (fx) => {
    const w = startedAmendment(fx, 'par');
    fx.call('po_amendment_submit', { amendmentId: w.amendmentId, idempotencyKey: 'par-submit' });
    return { workspaceId: fx.workspaceId, amendmentId: w.amendmentId, reason: 'Budget überschritten', actor: 'Genehmiger', idempotencyKey: 'par-1' };
  },

  // --- D236 Einkauf, slice PO: the new purchase-order writes. Each seeds through D02's own verbs; the double call
  // proves each is idempotent on rows (one confirmation, one copy, one delete, one approval, one overdue report).
  po_confirm_record: (fx) => {
    const w = amendablePo(fx, 'pcr');
    return { workspaceId: fx.workspaceId, poId: w.poId, supplierReference: 'AB-4711', confirmedDeliveryOn: '2026-08-15', actor: 'Einkäuferin', idempotencyKey: 'pcr-1' };
  },

  po_reopen: (fx) => {
    const w = amendablePo(fx, 'pro');
    fx.call('po_close_short', { poId: w.poId, idempotencyKey: 'pro-close' });
    fx.call('settings_set', { key: 'purchasing.allow_reopen', value: true, idempotencyKey: 'pro-set' });
    return { workspaceId: fx.workspaceId, poId: w.poId, reason: 'Nachlieferung angekündigt', actor: 'Einkäuferin', idempotencyKey: 'pro-1' };
  },

  po_delete: (fx) => {
    const s = purchasingSeed(fx, 'pdl');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 1, unitPriceRappen: 10000 }], idempotencyKey: 'pdl-po' });
    fx.call('settings_set', { key: 'purchasing.allow_delete_draft', value: true, idempotencyKey: 'pdl-set' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'pdl-1' };
  },

  po_duplicate: (fx) => {
    const s = purchasingSeed(fx, 'pdu');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'pdu-po' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'pdu-1' };
  },

  po_submit: (fx) => {
    const s = purchasingSeed(fx, 'psb');
    // A human-only money key: written as the owner's stored row (an agent's settings_set would only propose it).
    fx.deps.store.db
      .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'purchasing.approval_threshold_rappen', '10000', '2026-07-16T00:00:00.000Z', 'owner')")
      .run(fx.workspaceId);
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'psb-po' });
    return { workspaceId: fx.workspaceId, poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'psb-1' };
  },

  po_approve: (fx) => {
    const s = purchasingSeed(fx, 'pap');
    // A human-only money key: written as the owner's stored row (an agent's settings_set would only propose it).
    fx.deps.store.db
      .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'purchasing.approval_threshold_rappen', '10000', '2026-07-16T00:00:00.000Z', 'owner')")
      .run(fx.workspaceId);
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'pap-po' });
    fx.call('po_submit', { poId: po.poId, idempotencyKey: 'pap-sub' });
    return { workspaceId: fx.workspaceId, poId: po.poId, decision: 'approve', actor: 'Genehmiger', idempotencyKey: 'pap-1' };
  },

  po_overdue_scan: (fx) => {
    const s = purchasingSeed(fx, 'pov');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, expectedOn: '2026-01-05', lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'pov-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'pov-send' });
    fx.call('settings_set', { key: 'purchasing.overdue_event', value: true, idempotencyKey: 'pov-set' });
    return { workspaceId: fx.workspaceId, actor: 'Einkäuferin', idempotencyKey: 'pov-1' };
  },

  // --- D236 Einkauf (W3PO): a drop-ship draft from a confirmed sales order. The double call proves one draft.
  po_draft_from_sales_order: (fx) => {
    const s = purchasingSeed(fx, 'pdso');
    // A human-only money key: written as the owner's stored row (an agent's settings_set would only propose it).
    fx.deps.store.db
      .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'purchasing.dropship', 'true', '2026-07-16T00:00:00.000Z', 'owner')")
      .run(fx.workspaceId);
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Strecke AG', idempotencyKey: 'pdso-cust' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ itemId: s.itemId, quantityMilli: 3000, unitPriceMinor: 15000 }], idempotencyKey: 'pdso-so' });
    fx.call('sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'pdso-conf' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, supplierContactId: s.vendorId, actor: 'Einkäuferin', idempotencyKey: 'pdso-1' };
  },

  // --- D236 Einkauf (slice D), ek-send-mail: the sent order mailed to the supplier. The double call proves one mail.
  po_mail: (fx) => {
    const s = purchasingSeed(fx, 'pml');
    const v = fx.call('create_contact', { partyRole: 'vendor', name: 'Mail Lieferant AG', email: 'bestellung@lieferant.example', idempotencyKey: 'pml-supplier' });
    const po = fx.call('po_upsert', { supplierContactId: v.contact.id, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'pml-po' });
    fx.call('po_send', { poId: po.poId, idempotencyKey: 'pml-send' });
    fx.deps.emailRelay = recordingRelay();
    return { workspaceId: fx.workspaceId, poId: po.poId, confirmed: true, actor: 'Einkäuferin', idempotencyKey: 'pml-1' };
  },

  pipelines_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Grosskunden',
    idempotencyKey: 'dpu-1',
  }),

  pipeline_stages_upsert: (fx) => {
    const p = fx.call('pipelines_upsert', { name: 'Partnervertrieb', idempotencyKey: 'dps-seed' });
    return {
      workspaceId: fx.workspaceId,
      pipelineId: p.pipelineId,
      name: 'Verhandlung',
      probability: 75,
      idempotencyKey: 'dps-1',
    };
  },

  create_item: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Beratung',
    defaultUnitPriceMinor: 15000,
    idempotencyKey: 'ci-1',
  }),

  update_item: (fx) => {
    // D00 constrains `unit` to the ITEM_UNITS enum, so the patch uses an enum member ('hour'), not the
    // free-text 'Stunde' A09 once accepted.
    const i = fx.call('create_item', { name: 'Patch', defaultUnitPriceMinor: 100, idempotencyKey: 'ui-seed' });
    // US-D00.14a: the expense account and the input VAT code its purchase lines take.
    fx.call('vat_seed_defaults', {});
    return { workspaceId: fx.workspaceId, itemId: i.item.id, patch: { unit: 'hour', expenseAccountId: fx.accId('6500'), purchaseTaxCode: 'VST-M' }, expected: { unit: null, defaultUnitPriceMinor: 100, currency: 'CHF' } };
  },

  archive_item: (fx) => {
    const i = fx.call('create_item', { name: 'Archiv', defaultUnitPriceMinor: 100, idempotencyKey: 'ai-seed' });
    return { workspaceId: fx.workspaceId, itemId: i.item.id };
  },

  unarchive_item: (fx) => {
    const i = fx.call('create_item', { name: 'Zurück', defaultUnitPriceMinor: 100, idempotencyKey: 'uai-seed' });
    fx.call('archive_item', { itemId: i.item.id });
    return { workspaceId: fx.workspaceId, itemId: i.item.id };
  },

  // --- D00, the products/items master's new verbs ----------------------------------------------
  delete_item: (fx) => {
    // An unreferenced item: the census passes, so the hard-delete succeeds and then replays its
    // stored result on the double call (nothing left to delete, no second row).
    const i = fx.call('create_item', { name: 'Wegwerf', defaultUnitPriceMinor: 100, idempotencyKey: 'di-seed' });
    return { workspaceId: fx.workspaceId, itemId: i.item.id, idempotencyKey: 'di-1' };
  },

  item_categories_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Beratung',
    idempotencyKey: 'icu-1',
  }),

  // D00 S4a: a set of two seeded items. Every item carries the same code (or none, when the book charges no VAT),
  // so the Art. 19 test passes; the double call replays the memo and writes no second component row.
  item_components_set: (fx) => {
    const set = fx.call('create_item', { name: 'Gartenpaket', defaultUnitPriceMinor: 30000, idempotencyKey: 'ics-set' });
    const a = fx.call('create_item', { name: 'Planung', defaultUnitPriceMinor: 20000, idempotencyKey: 'ics-a' });
    const b = fx.call('create_item', { name: 'Pflanzen', defaultUnitPriceMinor: 10000, idempotencyKey: 'ics-b' });
    return {
      workspaceId: fx.workspaceId,
      itemId: set.item.id,
      components: [
        { itemId: a.item.id, quantityMilli: 1000 },
        { itemId: b.item.id, quantityMilli: 2000 },
      ],
      idempotencyKey: 'ics-1',
    };
  },

  item_categories_delete: (fx) => {
    const cat = fx.call('item_categories_upsert', { name: 'Weg', idempotencyKey: 'icd-seed' });
    return { workspaceId: fx.workspaceId, categoryId: cat.category.id, idempotencyKey: 'icd-1' };
  },

  price_lists_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Grosskunden',
    segment: 'key_account',
    idempotencyKey: 'plu-1',
  }),

  price_lists_set_price: (fx) => {
    const list = fx.call('price_lists_upsert', { name: 'Liste', segment: 'key_account', idempotencyKey: 'plsp-list' });
    const item = fx.call('create_item', { name: 'Artikel', defaultUnitPriceMinor: 5000, idempotencyKey: 'plsp-item' });
    return {
      workspaceId: fx.workspaceId,
      priceListId: list.priceList.id,
      itemId: item.item.id,
      priceMinor: 4200,
      validFrom: '2026-01-01',
      idempotencyKey: 'plsp-1',
    };
  },

  // The removals (F6). Both answer a COUNT of rows taken away rather than a bare ok, so the gate's
  // "two calls settle identically" claim is a claim about rows here and not only about the shape: a
  // replay under the same key returns the stored count, and a second row-level delete would have to
  // report a different one.
  price_lists_unset_price: (fx) => {
    const list = fx.call('price_lists_upsert', { name: 'Weg', segment: 'key_account', idempotencyKey: 'plup-list' });
    const item = fx.call('create_item', { name: 'Entfernt', defaultUnitPriceMinor: 5000, idempotencyKey: 'plup-item' });
    fx.call('price_lists_set_price', {
      priceListId: list.priceList.id,
      itemId: item.item.id,
      priceMinor: 4200,
      validFrom: '2026-01-01',
      idempotencyKey: 'plup-price',
    });
    return {
      workspaceId: fx.workspaceId,
      priceListId: list.priceList.id,
      itemId: item.item.id,
      idempotencyKey: 'plup-1',
    };
  },

  price_lists_delete: (fx) => {
    const list = fx.call('price_lists_upsert', { name: 'Aufgelöst', segment: 'retail', idempotencyKey: 'pld-list' });
    const item = fx.call('create_item', { name: 'Gelistet', defaultUnitPriceMinor: 5000, idempotencyKey: 'pld-item' });
    fx.call('price_lists_set_price', {
      priceListId: list.priceList.id,
      itemId: item.item.id,
      priceMinor: 4200,
      validFrom: '2026-01-01',
      idempotencyKey: 'pld-price',
    });
    return { workspaceId: fx.workspaceId, priceListId: list.priceList.id, idempotencyKey: 'pld-1' };
  },

  // D00 G1 (US-D00.37): a unit of an item under items.units = on (a box of 12). The double call replays under the key.
  item_unit_set: (fx) => {
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'items.units', value: 'on', idempotencyKey: 'ius-set' });
    const item = fx.call('create_item', { name: 'Flasche', defaultUnitPriceMinor: 120, unit: 'piece', idempotencyKey: 'ius-item' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, unit: 'box', num: 12, den: 1, idempotencyKey: 'ius-1' };
  },

  // D00 G1 (US-D00.37, row kopf-uom-site): a company conversion under items.units and items.units_by_company. The
  // double call replays under the key.
  unit_conversion_set: (fx) => {
    for (const key of ['items.units', 'items.units_by_company']) {
      getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key, value: 'on', idempotencyKey: `ucs-${key}` });
    }
    return { workspaceId: fx.workspaceId, fromUnit: 'crate', toUnit: 'bottle', num: 6, den: 1, idempotencyKey: 'ucs-1' };
  },

  // D00 G1 (US-D00.48): a group row, an amount off the base for every item of the group.
  price_lists_set_group_price: (fx) => {
    const list = fx.call('price_lists_upsert', { name: 'Gruppen', segment: 'key_account', idempotencyKey: 'plg-list' });
    return { workspaceId: fx.workspaceId, priceListId: list.priceList.id, priceGroup: 'WEIN', adjustMinor: -200, validFrom: '2026-01-01', idempotencyKey: 'plg-1' };
  },

  // D04.4a: a draft is changed at the rev that was read, and dropped at its rev.
  price_rules_draft: (fx) => {
    const rule = priceRuleWorld(fx, 'prd');
    return { workspaceId: fx.workspaceId, id: rule.id, rev: rule.rev, valueBp: -500, idempotencyKey: 'prd-1' };
  },
  price_rules_drop: (fx) => {
    const rule = priceRuleWorld(fx, 'prx');
    return { workspaceId: fx.workspaceId, id: rule.id, rev: rule.rev, idempotencyKey: 'prx-1' };
  },

  // D00 G1 (US-D00.48): the second person accepts a waiting row. The row is entered by another actor, so the
  // conformance actor decides it; the double call replays the one decision.
  price_change_decide: (fx) => {
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'items.price.approval', value: 'by_other', idempotencyKey: 'pcd-set' });
    const list = fx.call('price_lists_upsert', { name: 'Prüfung', segment: 'key_account', idempotencyKey: 'pcd-list' });
    const item = fx.call('create_item', { name: 'Geprüft', defaultUnitPriceMinor: 5000, idempotencyKey: 'pcd-item' });
    const row = fx.call('price_lists_set_price', { priceListId: list.priceList.id, itemId: item.item.id, priceMinor: 4200, validFrom: '2026-01-01', idempotencyKey: 'pcd-row' });
    fx.deps.store.db.prepare("UPDATE price_list_item SET created_by = 'user_other' WHERE id = ?").run(row.priceListItem.id);
    return { workspaceId: fx.workspaceId, priceRowId: row.priceListItem.id, decision: 'accept', idempotencyKey: 'pcd-1' };
  },

  // D00 S5a: the bulk set. The dry run answers the digest the commit must carry; the double call replays the act
  // under its key (one item_bulk_act row, the items moved once).
  items_bulk_update: (fx) => {
    // As a person: until the catalog dial (S6) the engine refuses every governed seat (human_only).
    fx.deps.actor = 'studio';
    const cat = fx.call('item_categories_upsert', { name: 'Sammel', idempotencyKey: 'ibu-cat' });
    const a = fx.call('create_item', { name: 'Bulk A', defaultUnitPriceMinor: 1000, idempotencyKey: 'ibu-a' });
    const b = fx.call('create_item', { name: 'Bulk B', defaultUnitPriceMinor: 2000, idempotencyKey: 'ibu-b' });
    const input = { itemIds: [a.item.id, b.item.id], set: { categoryId: cat.category.id } };
    const dry = fx.call('items_bulk_update', { ...input, dryRun: true });
    return { workspaceId: fx.workspaceId, ...input, digest: dry.digest, idempotencyKey: 'ibu-1' };
  },

  // D00 S6: the agent upsert (one created, one updated by Artikelnummer) and the import (preview, then commit by id).
  // As a person: the engine's catalog writer check refuses a governed seat at ask.
  items_upsert: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('create_item', { name: 'Stuhl', defaultUnitPriceMinor: 45000, sku: 'ST-1', idempotencyKey: 'iu-seed' });
    return {
      workspaceId: fx.workspaceId,
      items: [
        { sku: 'ST-1', defaultUnitPriceMinor: 47000 },
        { sku: 'TI-1', name: 'Tisch', defaultUnitPriceMinor: 129000 },
      ],
      idempotencyKey: 'iu-1',
    };
  },

  items_import_preview: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('create_item', { name: 'Lampe', defaultUnitPriceMinor: 9900, sku: 'LA-1', idempotencyKey: 'iip-seed' });
    return { workspaceId: fx.workspaceId, csv: 'Artikelnummer;Bezeichnung;Verkaufspreis\nLA-1;Lampe;1\'480.00\nKI-1;Kissen;29.90\n', idempotencyKey: 'iip-1' };
  },

  items_import_commit: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('create_item', { name: 'Regal', defaultUnitPriceMinor: 30000, sku: 'RE-1', idempotencyKey: 'iic-seed' });
    const preview = fx.call('items_import_preview', { csv: 'Artikelnummer;Bezeichnung;Verkaufspreis\nRE-1;Regal;320.00\nHO-1;Hocker;89.00\n', idempotencyKey: 'iic-prev' });
    return { workspaceId: fx.workspaceId, previewId: preview.previewId, idempotencyKey: 'iic-1' };
  },

  // A10 D315: a draft stored entry by entry: one act, its undo, and an earlier state brought back.
  document_edit: (fx) => {
    const { documentId, lineId } = editedDraft(fx, 'de', false);
    return { workspaceId: fx.workspaceId, documentId, ops: [{ op: 'line_set', lineId, fields: { quantityMilli: 3000 } }], idempotencyKey: 'de-1' };
  },
  document_undo: (fx) => {
    const { documentId, revisionId } = editedDraft(fx, 'du', true);
    return { workspaceId: fx.workspaceId, documentId, revisionId, idempotencyKey: 'du-1' };
  },
  document_restore: (fx) => {
    const { documentId } = editedDraft(fx, 'dr', true);
    const history = fx.call('document_history', { documentId });
    return { workspaceId: fx.workspaceId, documentId, revisionId: history.revisions.at(-1).revisionId, idempotencyKey: 'dr-1' };
  },

  // A10 US-A10.33: saved sets of lines, saved from a draft, deleted, and added to a draft sales order.
  line_set_save: (fx) => {
    const { documentId } = editedDraft(fx, 'lss', false);
    return { workspaceId: fx.workspaceId, name: 'Montage Dachstock', from: { documentId }, idempotencyKey: 'lss-1' };
  },
  line_set_delete: (fx) => {
    const { lineSet } = fx.call('line_set_save', { name: 'Reinigung', rows: [{ description: 'Endreinigung', unitPriceMinor: 24000 }], idempotencyKey: 'lsd-set' });
    return { workspaceId: fx.workspaceId, lineSetId: lineSet.id, idempotencyKey: 'lsd-1' };
  },
  sales_order_add_line_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Einschub AG', idempotencyKey: 'soal-contact' });
    const o = fx.call('sales_order_create', { contactId: c.contact.id, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 9000 }], idempotencyKey: 'soal-order' });
    const { lineSet } = fx.call('line_set_save', { name: 'Anfahrt und Abbau', rows: [{ description: 'Anfahrt', unitPriceMinor: 6000 }, { description: 'Abbau', quantityMilli: 2000, unitPriceMinor: 12000 }], idempotencyKey: 'soal-set' });
    return { workspaceId: fx.workspaceId, salesOrderId: o.salesOrder.id, lineSetId: lineSet.id, idempotencyKey: 'soal-1' };
  },

  // A10 US-A10.34: the reference of an invoice that is out, under its setting.
  issued_document_edit: (fx) => {
    fx.call('settings_set', { key: 'documents.edit_after_issue', value: 'on', idempotencyKey: 'ide-set' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachtrag AG', idempotencyKey: 'ide-contact' });
    const d = fx.call('create_document', { type: 'invoice', contactId: c.contact.id, lines: [{ description: 'Beratung', unitPriceMinor: 9000 }], reference: 'PO 17', idempotencyKey: 'ide-doc' });
    fx.call('issue_invoice', { invoiceId: d.document.id, idempotencyKey: 'ide-issue' });
    return { workspaceId: fx.workspaceId, documentId: d.document.id, fields: { reference: 'PO 71' }, reason: 'Zahlendreher', idempotencyKey: 'ide-1' };
  },

  // D00 US-D00.54: take an item price change into a draft whose line was filled from the item.
  document_item_changes_apply: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'masterdata.drafts', value: 'hint', idempotencyKey: 'dica-setting' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Hinweis AG', idempotencyKey: 'dica-contact' });
    const item = fx.call('create_item', { name: 'Hocker', defaultUnitPriceMinor: 12000, idempotencyKey: 'dica-item' });
    const itemId = item.item?.id ?? item.itemId;
    const doc = fx.call('create_document', {
      type: 'quote',
      contactId: c.contact.id,
      lines: [{ itemId, fillFromItem: true, taxCode: 'none' }],
      idempotencyKey: 'dica-seed',
    });
    fx.call('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: 'dica-up' });
    const hint = fx.call('document_item_changes', { documentId: doc.document.id });
    return { workspaceId: fx.workspaceId, documentId: doc.document.id, version: hint.version, idempotencyKey: 'dica-1' };
  },

  // D03 US-D03.42: one item named as the substitute of another. The double call replays the memo: one row, never two.
  item_substitute_set: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'items.substitutes', value: 'on', idempotencyKey: 'isu-setting' });
    const a = fx.call('create_item', { name: 'Regal Eiche', defaultUnitPriceMinor: 4500, idempotencyKey: 'isu-a' });
    const b = fx.call('create_item', { name: 'Regal Buche', defaultUnitPriceMinor: 4200, idempotencyKey: 'isu-b' });
    return { workspaceId: fx.workspaceId, itemId: a.item.id, substitutes: [{ itemId: b.item.id, bothWays: true }], idempotencyKey: 'isu-1' };
  },
  // D03 US-D03.55: how many days goods must still be good for at one customer. The double call replays the memo: one row.
  customer_days_left_set: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'delivery_notes.days_left', value: 'refuse', idempotencyKey: 'cdl-setting' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Quartierladen Muster', idempotencyKey: 'cdl-c' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, days: 30, idempotencyKey: 'cdl-1' };
  },
  // D03 US-D03.43 (D350): an agreed quantity and its call-off. The double call replays the memo: one agreement, one order.
  sales_agreement_save: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, ...agreementInput(fx, 'sas'), idempotencyKey: 'sas-1' };
  },
  sales_agreement_call_off: (fx) => {
    fx.deps.actor = 'studio';
    const a = fx.call('sales_agreement_save', { ...agreementInput(fx, 'sac'), idempotencyKey: 'sac-0' });
    return { workspaceId: fx.workspaceId, agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], idempotencyKey: 'sac-1' };
  },
  sales_agreement_close: (fx) => {
    fx.deps.actor = 'studio';
    const a = fx.call('sales_agreement_save', { ...agreementInput(fx, 'sax'), idempotencyKey: 'sax-0' });
    return { workspaceId: fx.workspaceId, agreementId: a.agreement.id, idempotencyKey: 'sax-1' };
  },
  // D00 slice G3 (US-D00.44): a stocked item's row for one warehouse. The setting is switched on first (D278: off by
  // default); the double call replays the memo and writes no second site row.
  item_site_set: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: 'iss-setting' });
    const item = fx.call('create_item', { name: 'Regalboden', defaultUnitPriceMinor: 4500, kind: 'product', stockType: 'stocked', idempotencyKey: 'iss-item' });
    const wh = fx.call('warehouse_create', { code: 'ISS-WH', name: 'Lager Ost', idempotencyKey: 'iss-wh' });
    return {
      workspaceId: fx.workspaceId,
      itemId: item.item.id,
      warehouseId: wh.warehouse.id,
      stockType: 'bought',
      purchaseBlock: 'warn',
      purchaseBlockReason: 'Lieferant wechselt',
      expected: { stockType: null, purchaseBlock: null },
      idempotencyKey: 'iss-1',
    };
  },

  // D00 slice G3 (US-D00.53): one warehouse's row copied into a second warehouse; the double call replays the
  // per-target memo and writes no second row.
  item_copy_to_sites: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'items.site_records', value: 'on', idempotencyKey: 'ict-setting' });
    const item = fx.call('create_item', { name: 'Werkbank', defaultUnitPriceMinor: 39000, kind: 'product', stockType: 'stocked', idempotencyKey: 'ict-item' });
    const from = fx.call('warehouse_create', { code: 'ICT-A', name: 'Lager West', idempotencyKey: 'ict-wa' });
    const to = fx.call('warehouse_create', { code: 'ICT-B', name: 'Lager Mitte', idempotencyKey: 'ict-wb' });
    fx.call('item_site_set', { itemId: item.item.id, warehouseId: from.warehouse.id, stockType: 'bought', leadTimeDays: 5, idempotencyKey: 'ict-src' });
    return {
      workspaceId: fx.workspaceId,
      itemId: item.item.id,
      fromWarehouseId: from.warehouse.id,
      warehouseIds: [to.warehouse.id],
      expected: { stockType: 'bought', leadTimeDays: 5 },
      idempotencyKey: 'ict-1',
    };
  },

  // D00 US-D00.25: a price typed wrong, put back from its history entry. The double call replays under the key: one
  // more entry, never two.
  item_history_restore: (fx) => {
    const item = fx.call('create_item', { name: 'Hobelbank', defaultUnitPriceMinor: 39000, idempotencyKey: 'ihr-item' });
    fx.call('update_item', { itemId: item.item.id, patch: { defaultUnitPriceMinor: 3900 } });
    const entry = fx.call('item_history', { itemId: item.item.id, field: 'defaultUnitPriceMinor' }).entries[0];
    return { workspaceId: fx.workspaceId, itemId: item.item.id, entryId: entry.id, idempotencyKey: 'ihr-1' };
  },

  // --- B00, projects master --------------------------------------------------------------------
  // Each scenario seeds its own C00 contact (and project) through the real verbs, then the gate
  // double-calls the verb under test: the whole-database comparison is what proves a replay writes
  // nothing.

  project_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Projekt AG', idempotencyKey: 'prc-seed' });
    return {
      workspaceId: fx.workspaceId,
      name: 'Website Relaunch',
      contactId: c.contact.id,
      budgetMinor: 500000,
      budgetHours: 80,
      startsOn: '2026-08-01',
      endsOn: '2026-12-31',
      idempotencyKey: 'prc-1',
    };
  },

  project_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Umbau AG', idempotencyKey: 'pru-seed' });
    const p = fx.call('project_create', { name: 'Umbau', contactId: c.contact.id, idempotencyKey: 'pru-proj' });
    return {
      workspaceId: fx.workspaceId,
      projectId: p.project.id,
      patch: { budgetMinor: 250000, name: 'Umbau Erdgeschoss' },
      idempotencyKey: 'pru-1',
    };
  },

  project_set_status: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Status AG', idempotencyKey: 'prs-seed' });
    const p = fx.call('project_create', { name: 'Rollout', contactId: c.contact.id, idempotencyKey: 'prs-proj' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, status: 'active', idempotencyKey: 'prs-1' };
  },

  project_delete: (fx) => {
    // A DRAFT with nothing referencing it: the census passes, so the hard-delete succeeds and the
    // double call replays its stored result (nothing left to delete, no second erasure).
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Verworfen AG', idempotencyKey: 'prd-seed' });
    const p = fx.call('project_create', { name: 'Verworfen', contactId: c.contact.id, idempotencyKey: 'prd-proj' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, idempotencyKey: 'prd-1' };
  },

  project_addition_add: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachtrag Bauherr AG', idempotencyKey: 'paa-seed' });
    const p = fx.call('project_create', { name: 'Anbau', contactId: c.contact.id, budgetMinor: 800000, idempotencyKey: 'paa-proj' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, title: 'Zusätzliche Etappe', agreedOn: '2026-07-10', amountMinor: 150000, idempotencyKey: 'paa-1' };
  },

  project_estimate_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Restaufwand AG', idempotencyKey: 'pes-seed' });
    const p = fx.call('project_create', { name: 'Umbau Rest', contactId: c.contact.id, budgetMinor: 800000, idempotencyKey: 'pes-proj' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, hours: 12, note: 'Abnahme und Doku', idempotencyKey: 'pes-1' };
  },

  project_addition_withdraw: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachtrag Zurück AG', idempotencyKey: 'paw-seed' });
    const p = fx.call('project_create', { name: 'Umbau', contactId: c.contact.id, budgetMinor: 800000, idempotencyKey: 'paw-proj' });
    const a = fx.call('project_addition_add', { projectId: p.project.id, title: 'Etappe zwei', amountMinor: 90000, idempotencyKey: 'paw-add' });
    return { workspaceId: fx.workspaceId, additionId: a.addition.id, reason: 'doppelt erfasst', idempotencyKey: 'paw-1' };
  },

  project_phase_add: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Phase AG', idempotencyKey: 'ppa-seed' });
    const p = fx.call('project_create', { name: 'Etappen', contactId: c.contact.id, budgetMinor: 300000, idempotencyKey: 'ppa-proj' });
    return {
      workspaceId: fx.workspaceId,
      projectId: p.project.id,
      name: 'Konzept',
      sort: 1,
      budgetMinor: 100000,
      milestoneOn: '2026-09-30',
      idempotencyKey: 'ppa-1',
    };
  },

  project_phase_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Phasen Patch AG', idempotencyKey: 'ppu-seed' });
    const p = fx.call('project_create', { name: 'Patchbar', contactId: c.contact.id, idempotencyKey: 'ppu-proj' });
    const ph = fx.call('project_phase_add', { projectId: p.project.id, name: 'Bau', idempotencyKey: 'ppu-phase' });
    return {
      workspaceId: fx.workspaceId,
      phaseId: ph.phase.id,
      patch: { budgetMinor: 50000, sort: 2 },
      idempotencyKey: 'ppu-1',
    };
  },

  project_phase_done: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Meilenstein AG', idempotencyKey: 'ppd-seed' });
    const p = fx.call('project_create', { name: 'Fertig', contactId: c.contact.id, idempotencyKey: 'ppd-proj' });
    const ph = fx.call('project_phase_add', {
      projectId: p.project.id,
      name: 'Abnahme',
      milestoneOn: '2026-10-01',
      idempotencyKey: 'ppd-phase',
    });
    return { workspaceId: fx.workspaceId, phaseId: ph.phase.id, doneAt: '2026-10-02', idempotencyKey: 'ppd-1' };
  },

  // --- D239 (area 09, B00): the project record's new writes ----------------------------------------

  project_reopen: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Wieder AG', idempotencyKey: 'pro-seed' });
    const p = fx.call('project_create', { name: 'Wieder offen', contactId: c.contact.id, idempotencyKey: 'pro-proj' });
    fx.call('project_set_status', { projectId: p.project.id, status: 'active', idempotencyKey: 'pro-act' });
    fx.call('project_set_status', { projectId: p.project.id, status: 'closed', idempotencyKey: 'pro-close' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, reason: 'Nacharbeit vereinbart', idempotencyKey: 'pro-1' };
  },

  project_duplicate: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Kopie AG', idempotencyKey: 'pdu-seed' });
    const p = fx.call('project_create', { name: 'Vorbild', contactId: c.contact.id, budgetHours: 7.5, idempotencyKey: 'pdu-proj' });
    fx.call('project_phase_add', { projectId: p.project.id, name: 'Konzept', idempotencyKey: 'pdu-phase' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, idempotencyKey: 'pdu-1' };
  },

  project_from_quote: (fx) => {
    fx.call('settings_set', { key: 'projects.from_quote', value: 'on', idempotencyKey: 'pfq-set' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Offerte AG', idempotencyKey: 'pfq-contact' });
    const doc = fx.call('create_document', { type: 'quote', contactId: c.contact.id, lines: [{ unitPriceMinor: 120000 }], idempotencyKey: 'pfq-create' });
    fx.call('transition_document', { documentId: doc.document.id, to: 'issued', idempotencyKey: 'pfq-issue' });
    fx.call('transition_document', { documentId: doc.document.id, to: 'sent', idempotencyKey: 'pfq-send' });
    fx.call('transition_document', { documentId: doc.document.id, to: 'accepted', idempotencyKey: 'pfq-accept' });
    return { workspaceId: fx.workspaceId, documentId: doc.document.id, idempotencyKey: 'pfq-1' };
  },

  project_phase_delete: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Phase weg AG', idempotencyKey: 'ppx-seed' });
    const p = fx.call('project_create', { name: 'Schlank', contactId: c.contact.id, idempotencyKey: 'ppx-proj' });
    const ph = fx.call('project_phase_add', { projectId: p.project.id, name: 'Überflüssig', idempotencyKey: 'ppx-phase' });
    return { workspaceId: fx.workspaceId, phaseId: ph.phase.id, idempotencyKey: 'ppx-1' };
  },

  project_phase_reorder: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Reihe AG', idempotencyKey: 'ppr-seed' });
    const p = fx.call('project_create', { name: 'Reihenfolge', contactId: c.contact.id, idempotencyKey: 'ppr-proj' });
    const a = fx.call('project_phase_add', { projectId: p.project.id, name: 'Erst', idempotencyKey: 'ppr-a' });
    const b = fx.call('project_phase_add', { projectId: p.project.id, name: 'Dann', idempotencyKey: 'ppr-b' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, phaseIds: [b.phase.id, a.phase.id], idempotencyKey: 'ppr-1' };
  },

  project_member_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Team AG', idempotencyKey: 'pms-seed' });
    const p = fx.call('project_create', { name: 'Teamarbeit', contactId: c.contact.id, idempotencyKey: 'pms-proj' });
    // A seated member, so the replaced list is not empty: an empty list mutated is the same list, and the
    // idempotency sweep could not tell a changed argument from a replay.
    fx.call('invite_member', { email: 'team@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'pms-inv' });
    const members = fx.call('list_members', {}).members;
    const user = members.find((m) => m.email === 'team@beispiel.ch') ?? members[members.length - 1];
    return { workspaceId: fx.workspaceId, projectId: p.project.id, userIds: [user.userId], idempotencyKey: 'pms-1' };
  },

  project_activity_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Tätig AG', idempotencyKey: 'pas-seed' });
    const p = fx.call('project_create', { name: 'Tätigkeiten', contactId: c.contact.id, idempotencyKey: 'pas-proj' });
    const i = fx.call('create_item', { name: 'Beratung', defaultUnitPriceMinor: 15000, idempotencyKey: 'pas-item' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, activities: [{ itemId: i.item.id, billable: true }], idempotencyKey: 'pas-1' };
  },

  project_import_commit: (fx) => {
    fx.call('create_contact', { partyRole: 'customer', name: 'Import AG', idempotencyKey: 'pic-seed' });
    const csv = 'Nummer;Name;Kunde;Budget;Stunden\nIM-1;Dachsanierung;Import AG;12000.00;7,5\n';
    const preview = fx.call('project_import_preview', { csv });
    return { workspaceId: fx.workspaceId, csv, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'pic-1' };
  },

  // --- B01, time tracking ----------------------------------------------------------------------
  // Each scenario seeds its own world through the real verbs (a C00 contact, a B00 project, and a
  // default rate card, because time_start/time_log refuse with no_rate_defined until a card
  // exists), then the gate double-calls the verb under test.

  time_start: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Zeit AG', idempotencyKey: 'tst-seed' });
    const p = fx.call('project_create', { name: 'Zeiterfassung', contactId: c.contact.id, idempotencyKey: 'tst-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tst-rate' });
    return { workspaceId: fx.workspaceId, userId: 'user-f', projectId: p.project.id, notes: 'Konzept', idempotencyKey: 'tst-1' };
  },

  time_stop: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Stopp AG', idempotencyKey: 'tsp-seed' });
    const p = fx.call('project_create', { name: 'Laufend', contactId: c.contact.id, idempotencyKey: 'tsp-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tsp-rate' });
    const e = fx.call('time_start', { userId: 'user-f', projectId: p.project.id, idempotencyKey: 'tsp-start' });
    return { workspaceId: fx.workspaceId, entryId: e.entry.id, idempotencyKey: 'tsp-1' };
  },

  time_log: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nachtrag AG', idempotencyKey: 'tlg-seed' });
    const p = fx.call('project_create', { name: 'Nachtrag', contactId: c.contact.id, idempotencyKey: 'tlg-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 18000, validFrom: '2026-01-01', idempotencyKey: 'tlg-rate' });
    return {
      workspaceId: fx.workspaceId,
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-10T09:00:00.000Z',
      minutes: 90,
      billable: true,
      notes: 'Sitzung',
      idempotencyKey: 'tlg-1',
    };
  },

  time_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Korrektur AG', idempotencyKey: 'tup-seed' });
    const p = fx.call('project_create', { name: 'Korrigierbar', contactId: c.contact.id, idempotencyKey: 'tup-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tup-rate' });
    const e = fx.call('time_log', {
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-09T08:00:00.000Z',
      minutes: 60,
      idempotencyKey: 'tup-log',
    });
    return { workspaceId: fx.workspaceId, entryId: e.entry.id, patch: { minutes: 75, notes: 'korrigiert' }, idempotencyKey: 'tup-1' };
  },

  time_delete: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Streichung AG', idempotencyKey: 'tde-seed' });
    const p = fx.call('project_create', { name: 'Gestrichen', contactId: c.contact.id, idempotencyKey: 'tde-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tde-rate' });
    const e = fx.call('time_log', {
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-08T08:00:00.000Z',
      minutes: 30,
      idempotencyKey: 'tde-log',
    });
    return { workspaceId: fx.workspaceId, entryId: e.entry.id, idempotencyKey: 'tde-1' };
  },

  time_submit: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Einreichung AG', idempotencyKey: 'tsu-seed' });
    const p = fx.call('project_create', { name: 'Einreichbar', contactId: c.contact.id, idempotencyKey: 'tsu-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tsu-rate' });
    fx.call('time_log', {
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-07T08:00:00.000Z',
      minutes: 120,
      idempotencyKey: 'tsu-log',
    });
    return { workspaceId: fx.workspaceId, period: '2026-07', idempotencyKey: 'tsu-1' };
  },

  time_approve: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Freigabe AG', idempotencyKey: 'tap-seed' });
    const p = fx.call('project_create', { name: 'Freigebbar', contactId: c.contact.id, idempotencyKey: 'tap-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tap-rate' });
    fx.call('time_log', {
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-06T08:00:00.000Z',
      minutes: 45,
      idempotencyKey: 'tap-log',
    });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'tap-submit' });
    return { workspaceId: fx.workspaceId, entryIds: s.entryIds, idempotencyKey: 'tap-1' };
  },

  time_lock: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Sperrung AG', idempotencyKey: 'tlk-seed' });
    const p = fx.call('project_create', { name: 'Sperrbar', contactId: c.contact.id, idempotencyKey: 'tlk-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tlk-rate' });
    fx.call('time_log', {
      userId: 'user-g',
      projectId: p.project.id,
      startedAt: '2026-07-05T08:00:00.000Z',
      minutes: 60,
      idempotencyKey: 'tlk-log',
    });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'tlk-submit' });
    fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'tlk-approve' });
    return { workspaceId: fx.workspaceId, period: '2026-07', idempotencyKey: 'tlk-1' };
  },

  // D239 pj-appr-reject: a submitted entry goes back to open with its reason.
  time_reject: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Rückgabe AG', idempotencyKey: 'trj-seed' });
    const p = fx.call('project_create', { name: 'Rückgebbar', contactId: c.contact.id, idempotencyKey: 'trj-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'trj-rate' });
    fx.call('time_log', { userId: 'user-g', projectId: p.project.id, startedAt: '2026-07-07T08:00:00.000Z', minutes: 30, idempotencyKey: 'trj-log' });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'trj-submit' });
    return { workspaceId: fx.workspaceId, entryIds: s.entryIds, reason: 'Projekt falsch gewählt', idempotencyKey: 'trj-1' };
  },

  // D239 pj-appr-reopen: with time.reopen_approval on, an approved entry goes back to open with a reason.
  time_reopen: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Wiedereröffnung AG', idempotencyKey: 'tro-seed' });
    const p = fx.call('project_create', { name: 'Wieder offen', contactId: c.contact.id, idempotencyKey: 'tro-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tro-rate' });
    fx.call('time_log', { userId: 'user-g', projectId: p.project.id, startedAt: '2026-07-08T08:00:00.000Z', minutes: 30, idempotencyKey: 'tro-log' });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'tro-submit' });
    fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'tro-approve' });
    fx.call('settings_set', { key: 'time.reopen_approval', value: 'on', idempotencyKey: 'tro-setting' });
    return { workspaceId: fx.workspaceId, entryIds: s.entryIds, reason: 'Freigabe zu früh erteilt', idempotencyKey: 'tro-1' };
  },

  // D239 pj-io-import-time: a synthetic two-line CSV, previewed, then committed under the preview's hash.
  time_import_commit: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH', idempotencyKey: 'tic-seed' });
    fx.call('project_create', { name: 'Umbau Atelier', code: 'P-IMP', contactId: c.contact.id, idempotencyKey: 'tic-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'tic-rate' });
    const csv = 'Datum;Projekt;Dauer;Notiz\n06.07.2026;P-IMP;1,5;Planung\n07.07.2026;P-IMP;0:45;Besprechung\n';
    const preview = fx.call('time_import_preview', { csv, userId: 'user-g' });
    return { workspaceId: fx.workspaceId, csv, userId: 'user-g', expectPreviewSha256: preview.previewSha256, idempotencyKey: 'tic-1' };
  },

  rate_card_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    scope: 'default',
    rateMinor: 15000,
    currency: 'CHF',
    validFrom: '2026-01-01',
    idempotencyKey: 'rcu-1',
  }),

  // D239 (area 09, B03): one project's budget decisions (a monthly budget split per person) and one person's
  // weekly capacity. Absolute setters with a key: the double call replays.
  costing_budget_plan_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Budgetplan AG', idempotencyKey: 'cbps-seed' });
    const p = fx.call('project_create', { name: 'Budgetplan', contactId: c.contact.id, budgetHours: 20, idempotencyKey: 'cbps-proj' });
    return {
      workspaceId: fx.workspaceId,
      projectId: p.project.id,
      period: 'month',
      splitBy: 'person',
      alertBp: 9000,
      splits: [{ ref: 'user-a', budgetHours: 7.5 }],
      idempotencyKey: 'cbps-1',
    };
  },

  costing_capacity_set: (fx) => ({ workspaceId: fx.workspaceId, userId: 'user-cap', weeklyHours: 33.6, idempotencyKey: 'ccs-1' }),

  // D239 pj-rate-basis: one project resolves activity cards first.
  time_project_rate_basis_set: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Satzwahl AG', idempotencyKey: 'tprb-seed' });
    const p = fx.call('project_create', { name: 'Satzwahl', contactId: c.contact.id, idempotencyKey: 'tprb-proj' });
    return { workspaceId: fx.workspaceId, projectId: p.project.id, basis: 'activity_first', idempotencyKey: 'tprb-1' };
  },

  rate_card_end: (fx) => {
    const card = fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'rce-seed' });
    return { workspaceId: fx.workspaceId, rateCardId: card.rateCard.id, validTo: '2026-12-31', idempotencyKey: 'rce-1' };
  },

  // --- B02, time -> billing --------------------------------------------------------------------
  // Each scenario seeds its own world through the real verbs (a C00 contact, a B00 project, a
  // default rate card, then logs, submits and approves one hour), because generation reads only
  // approved+billable+unbilled entries. The gate then double-calls the verb under test: generation
  // replays to the same draft (no second invoice, no second flip), release replays to a no-op.
  billing_generate_invoice: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Faktura Zeit AG', idempotencyKey: 'bgi-contact' });
    const p = fx.call('project_create', { name: 'Verrechenbar', contactId: c.contact.id, idempotencyKey: 'bgi-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'bgi-rate' });
    fx.call('time_log', { userId: 'user-f', projectId: p.project.id, startedAt: '2026-07-06T08:00:00.000Z', minutes: 90, idempotencyKey: 'bgi-log' });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'bgi-submit' });
    const a = fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'bgi-approve' });
    return { workspaceId: fx.workspaceId, contactId: c.contact.id, timeEntryIds: a.approvedEntryIds, idempotencyKey: 'bgi-1' };
  },

  billing_release_time: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Freigabe Zeit AG', idempotencyKey: 'brt-contact' });
    const p = fx.call('project_create', { name: 'Freigebbar Zeit', contactId: c.contact.id, idempotencyKey: 'brt-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'brt-rate' });
    fx.call('time_log', { userId: 'user-f', projectId: p.project.id, startedAt: '2026-07-05T08:00:00.000Z', minutes: 60, idempotencyKey: 'brt-log' });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'brt-submit' });
    const a = fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'brt-approve' });
    const inv = fx.call('billing_generate_invoice', { contactId: c.contact.id, timeEntryIds: a.approvedEntryIds, idempotencyKey: 'brt-gen' });
    return { workspaceId: fx.workspaceId, invoiceId: inv.invoiceId, idempotencyKey: 'brt-1' };
  },

  // D239 (area 09): the credit-note give-back, the fixed fee and the milestone fee. Each seeds its own world; a
  // replay of the same key returns the first result (one release, one fee draft).
  billing_release_credited_time: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Gutschrift Zeit AG', idempotencyKey: 'brc-contact' });
    const p = fx.call('project_create', { name: 'Gutgeschrieben', contactId: c.contact.id, idempotencyKey: 'brc-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'brc-rate' });
    fx.call('time_log', { userId: 'user-f', projectId: p.project.id, startedAt: '2026-07-07T08:00:00.000Z', minutes: 60, idempotencyKey: 'brc-log' });
    const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: 'brc-submit' });
    const a = fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'brc-approve' });
    const inv = fx.call('billing_generate_invoice', { contactId: c.contact.id, timeEntryIds: a.approvedEntryIds, idempotencyKey: 'brc-gen' });
    fx.call('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: 'brc-issue' });
    const cn = fx.call('create_credit_note', { fromInvoiceId: inv.invoiceId, idempotencyKey: 'brc-cn' });
    const cnId = cn.creditNote?.id ?? cn.document?.id;
    fx.call('issue_credit_note', { creditNoteId: cnId, idempotencyKey: 'brc-icn' });
    return { workspaceId: fx.workspaceId, creditNoteId: cnId, idempotencyKey: 'brc-1' };
  },

  billing_generate_fixed_fee: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Pauschal Zeit AG', idempotencyKey: 'bff-contact' });
    const p = fx.call('project_create', { name: 'Pauschalprojekt', contactId: c.contact.id, idempotencyKey: 'bff-proj' });
    for (const ddl of ['ALTER TABLE project ADD COLUMN billing_method TEXT', 'ALTER TABLE project ADD COLUMN fixed_fee_minor INTEGER']) {
      try { fx.deps.store.db.exec(ddl); } catch { /* B00 carries the column */ }
    }
    fx.deps.store.db.prepare("UPDATE project SET billing_method = 'fixed', fixed_fee_minor = 300000 WHERE id = ?").run(p.project.id);
    return { workspaceId: fx.workspaceId, projectId: p.project.id, idempotencyKey: 'bff-1' };
  },

  billing_generate_milestone: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Meilenstein Zeit AG', idempotencyKey: 'bgm-contact' });
    const p = fx.call('project_create', { name: 'Meilensteinprojekt', contactId: c.contact.id, idempotencyKey: 'bgm-proj' });
    try { fx.deps.store.db.exec('ALTER TABLE project_phase ADD COLUMN fee_minor INTEGER'); } catch { /* B00 carries the column */ }
    const ph = fx.call('project_phase_add', { projectId: p.project.id, name: 'Entwurf', milestoneOn: '2026-07-10', idempotencyKey: 'bgm-phase' });
    const phaseId = ph.phase?.id ?? ph.phaseId;
    fx.deps.store.db.prepare('UPDATE project_phase SET fee_minor = 90000 WHERE id = ?').run(phaseId);
    fx.call('project_phase_done', { phaseId, idempotencyKey: 'bgm-done' });
    fx.deps.store.db
      .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'billing.milestone_fees', '\"on\"', '2026-07-16T09:00:00.000Z', 'user_1')")
      .run(fx.workspaceId);
    return { workspaceId: fx.workspaceId, phaseId, idempotencyKey: 'bgm-1' };
  },

  // --- B04, retainers & mandates ---------------------------------------------------------------
  // Each scenario seeds its own world through the real verbs (a C00 contact, a B00 project, a default
  // rate card, then June time logged/submitted/approved), because generation reads only ended-period
  // approved+billable+unbilled entries. The fixture clock is 2026-07-16, so period 2026-06 has ended.
  // The gate double-calls: create/update/close/generate replay to the same row/draft via their key,
  // and run_due is idempotent per period via the fee-draw guard (a second tick generates nothing).
  retainer_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Mandat AG', idempotencyKey: 'rc-contact' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      period: 'monthly',
      feeRappen: 250000,
      includedHours: 10,
      capRappen: 400000,
      rollover: true,
      startsOn: '2026-01-01',
      // D234 W0 (US-B04.6): the Mandat's own VAT code; `none` is the not-taxable choice.
      taxCode: 'none',
      // D234 W1: the record members W1 adds, at their default or a plain value.
      feeTiming: 'arrears',
      overuse: 'bill',
      rolloverMaxMinutes: 120,
      capMode: 'coverage',
      noticeDays: 30,
      name: 'Treuhandmandat Mandat AG',
      feeText: 'Buchhaltung, {Periode}',
      dueDays: 30,
      idempotencyKey: 'rc-1',
    };
  },

  retainer_update: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Korrektur Mandat AG', idempotencyKey: 'rmu-contact' });
    const r = fx.call('retainer_create', {
      contactId: c.contact.id,
      period: 'monthly',
      feeRappen: 200000,
      includedHours: 8,
      rollover: false,
      startsOn: '2026-01-01',
      idempotencyKey: 'rmu-ret',
    });
    // D234 W0 (US-B04.11): January to June are closed and unbilled at the fixture clock, so a coverage
    // change needs the audited override; the double-call replays it without a second audit row.
    return {
      workspaceId: fx.workspaceId,
      retainerId: r.retainer.id,
      patch: { feeRappen: 300000, rollover: true },
      applyToPending: true,
      reason: 'Neuer Vertrag ab Januar',
      idempotencyKey: 'rmu-1',
    };
  },

  retainer_close: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Ende Mandat AG', idempotencyKey: 'rcl-contact' });
    // starts_on in the CURRENT month (2026-07): no period has ended at the fixture clock, so there is
    // no pending period and close succeeds without skipFinal.
    const r = fx.call('retainer_create', {
      contactId: c.contact.id,
      period: 'monthly',
      feeRappen: 180000,
      includedHours: 5,
      rollover: false,
      startsOn: '2026-07-01',
      idempotencyKey: 'rcl-ret',
    });
    // D234 W1 (US-B04.20): an agreed last day at the year end keeps it active until then.
    return { workspaceId: fx.workspaceId, retainerId: r.retainer.id, endsOn: '2026-12-31', idempotencyKey: 'rcl-1' };
  },

  retainer_generate_invoice: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Faktura Mandat AG', idempotencyKey: 'rg-contact' });
    const p = fx.call('project_create', { name: 'Mandat Projekt', contactId: c.contact.id, idempotencyKey: 'rg-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'rg-rate' });
    fx.call('time_log', { userId: 'user-f', projectId: p.project.id, startedAt: '2026-06-10T08:00:00.000Z', minutes: 120, idempotencyKey: 'rg-log' });
    const s = fx.call('time_submit', { period: '2026-06', idempotencyKey: 'rg-submit' });
    fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'rg-approve' });
    const r = fx.call('retainer_create', {
      contactId: c.contact.id,
      projectId: p.project.id,
      period: 'monthly',
      feeRappen: 250000,
      includedHours: 1,
      capRappen: 20000,
      rollover: false,
      startsOn: '2026-06-01',
      idempotencyKey: 'rg-ret',
    });
    return { workspaceId: fx.workspaceId, retainerId: r.retainer.id, periodKey: '2026-06', idempotencyKey: 'rg-1' };
  },

  retainer_run_due: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Faellig Mandat AG', idempotencyKey: 'rd-contact' });
    const p = fx.call('project_create', { name: 'Faellig Projekt', contactId: c.contact.id, idempotencyKey: 'rd-proj' });
    fx.call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'rd-rate' });
    fx.call('time_log', { userId: 'user-f', projectId: p.project.id, startedAt: '2026-06-12T08:00:00.000Z', minutes: 60, idempotencyKey: 'rd-log' });
    const s = fx.call('time_submit', { period: '2026-06', idempotencyKey: 'rd-submit' });
    fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: 'rd-approve' });
    fx.call('retainer_create', {
      contactId: c.contact.id,
      projectId: p.project.id,
      period: 'monthly',
      feeRappen: 200000,
      includedHours: 2,
      rollover: false,
      startsOn: '2026-06-01',
      idempotencyKey: 'rd-ret',
    });
    return { workspaceId: fx.workspaceId, asOf: '2026-07-16' };
  },

  // --- F01, report builder ---------------------------------------------------------------------
  // The lists compose the always-present `contacts` source and the statements answer over an empty journal, so none
  // needs a seeded ledger: a saved report holds a QUERY, not a figure. The gate re-calls each verb with the identical input and
  // proves the write happened once (§H-IDEMPOTENT via the store's idempotency table).
  reports_save: (fx) => ({
    workspaceId: fx.workspaceId,
    // F01 §0b: a saved STATEMENT, the settings it opens with and never a figure. The list path is what the update,
    // duplicate, delete and schedule scenarios below save first.
    name: 'Bilanz, letztes Quartal',
    source: 'balance_sheet',
    statement: { period: { mode: 'moving', span: 'quarter', which: 'last' }, compare: 'year' },
    idempotencyKey: 'f01-save-1',
  }),
  reports_update: (fx) => {
    const r = fx.call('reports_save', { name: 'Kontakte', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-upd-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, patch: { name: 'Kontakte v2', columns: ['name', 'email'] }, idempotencyKey: 'f01-upd-1' };
  },
  reports_duplicate: (fx) => {
    const r = fx.call('reports_save', { name: 'Kontakte', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-dup-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, idempotencyKey: 'f01-dup-1' };
  },
  reports_restore: (fx) => {
    const r = fx.call('reports_save', { name: 'Kontakte', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-res-save' });
    fx.call('reports_update', { reportId: r.report.id, patch: { name: 'Anders' }, idempotencyKey: 'f01-res-upd' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, version: 1, ifVersion: 2, idempotencyKey: 'f01-res-1' };
  },
  reports_delete: (fx) => {
    const r = fx.call('reports_save', { name: 'Wegwerf', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-del-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, idempotencyKey: 'f01-del-1' };
  },
  reports_run: (fx) => {
    const r = fx.call('reports_save', { name: 'Lauf', source: 'income_statement', statement: { period: { mode: 'fixed', from: '2026-01-01', to: '2026-03-31' }, compare: 'none' }, idempotencyKey: 'f01-run-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, idempotencyKey: 'f01-run-1' };
  },
  reports_schedule: (fx) => {
    const r = fx.call('reports_save', { name: 'Plan', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-sch-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id, schedule: { freq: 'monthly', at: '08:00', dayOfMonth: 1 }, idempotencyKey: 'f01-sch-1' };
  },

  // --- D01, inventory / stock ------------------------------------------------------------------
  // The valuation and commit scenarios lean on the KMU seed's 1200/4200 accounts (present from
  // create_workspace) and on the shared `stockSeed` helper (item + location + one receipt).
  stock_location_upsert: (fx) => ({ workspaceId: fx.workspaceId, name: 'Hauptlager', type: 'warehouse', idempotencyKey: 'sloc-1' }),
  stock_move: (fx) => {
    // US-J02.9: goods taken for a customer's job, the movement that reads the most.
    const s = stockSeed(fx, 'smv');
    const actor = fx.deps.actor;
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'stock.on_projects', value: 'on', idempotencyKey: 'smv-set' });
    const customer = fx.call('create_contact', { partyRole: 'customer', name: 'Hofladen Brunner', idempotencyKey: 'smv-c' });
    const job = fx.call('project_create', { name: 'Regal einbauen', contactId: customer.contact.id, idempotencyKey: 'smv-p' });
    fx.call('project_set_status', { projectId: job.project.id, status: 'active', idempotencyKey: 'smv-ps' });
    fx.deps.actor = actor;
    return {
      workspaceId: fx.workspaceId,
      itemId: s.itemId,
      locationId: s.locationId,
      qty: 2,
      reason: 'issue',
      projectId: job.project.id,
      movedAt: '2026-03-02',
      idempotencyKey: 'smv-1',
    };
  },
  stock_run_valuation: (fx) => {
    stockSeed(fx, 'sval');
    return { workspaceId: fx.workspaceId, method: 'weighted_avg', asOf: '2026-03-31', idempotencyKey: 'sval-1' };
  },
  stock_stocktake_open: (fx) => {
    stockSeed(fx, 'sto');
    return { workspaceId: fx.workspaceId, frozenAt: '2026-03-31', idempotencyKey: 'sto-1' };
  },
  stock_stocktake_count: (fx) => {
    stockSeed(fx, 'stc');
    const st = fx.call('stock_stocktake_open', { frozenAt: '2026-03-31', idempotencyKey: 'stc-open' });
    const ln = st.lines[0];
    return { workspaceId: fx.workspaceId, sessionId: st.session.id, itemId: ln.item_id, locationId: ln.location_id, countedQty: 8 };
  },
  stock_stocktake_commit: (fx) => {
    stockSeed(fx, 'stcom');
    const st = fx.call('stock_stocktake_open', { frozenAt: '2026-03-31', idempotencyKey: 'stcom-open' });
    const ln = st.lines[0];
    fx.call('stock_stocktake_count', { sessionId: st.session.id, itemId: ln.item_id, locationId: ln.location_id, countedQty: ln.book_qty - 1 });
    // D284 dec-6: a count that books a difference is committed by a person (this family has no approval step).
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, sessionId: st.session.id, idempotencyKey: 'stcom-1' };
  },
  stock_stocktake_cancel: (fx) => {
    stockSeed(fx, 'stcan');
    const st = fx.call('stock_stocktake_open', { frozenAt: '2026-03-31', idempotencyKey: 'stcan-open' });
    return { workspaceId: fx.workspaceId, sessionId: st.session.id, reason: 'Doppelt eröffnet', idempotencyKey: 'stcan-1' };
  },

  // --- A10, document lifecycle -----------------------------------------------------------------
  create_document: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Beleg AG', idempotencyKey: 'crd-contact' });
    return {
      workspaceId: fx.workspaceId,
      type: 'quote',
      contactId: c.contact.id,
      lines: [{ description: 'Beratung', unitPriceMinor: 15000 }],
      idempotencyKey: 'crd-1',
    };
  },

  update_document: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Patch Beleg AG', idempotencyKey: 'ud-contact' });
    const doc = fx.call('create_document', {
      type: 'quote',
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 15000 }],
      idempotencyKey: 'ud-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      documentId: doc.document.id,
      patch: { notes: 'Zweite Fassung' },
      idempotencyKey: 'ud-1',
    };
  },

  // A quote issue posts nothing (no delegate needed), so it is the safe write to exercise the
  // transition verb: it succeeds and replays cleanly without an A11 poster registered.
  transition_document: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Übergang AG', idempotencyKey: 'td-contact' });
    const doc = fx.call('create_document', {
      type: 'quote',
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 15000 }],
      idempotencyKey: 'td-seed',
    });
    return { workspaceId: fx.workspaceId, documentId: doc.document.id, to: 'issued', idempotencyKey: 'td-1' };
  },

  convert_document: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Wandel AG', idempotencyKey: 'cd-contact' });
    const doc = fx.call('create_document', {
      type: 'quote',
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 15000 }],
      idempotencyKey: 'cd-seed-create',
    });
    fx.call('transition_document', { documentId: doc.document.id, to: 'issued', idempotencyKey: 'cd-seed-issue' });
    fx.call('transition_document', { documentId: doc.document.id, to: 'sent', idempotencyKey: 'cd-seed-send' });
    fx.call('transition_document', { documentId: doc.document.id, to: 'accepted', idempotencyKey: 'cd-seed-accept' });
    return { workspaceId: fx.workspaceId, documentId: doc.document.id, toType: 'order', idempotencyKey: 'cd-1' };
  },

  // A10 US-A10.18 (S5a): a duplicate is a new draft; the twice-called gate proves the replay under the
  // same key returns the first duplicate and writes no second row.
  duplicate_document: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Kopie AG', idempotencyKey: 'dd-contact' });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      lines: [{ description: 'Wartung', unitPriceMinor: 15000 }],
      idempotencyKey: 'dd-seed',
    });
    return { workspaceId: fx.workspaceId, documentId: doc.document.id, idempotencyKey: 'dd-1' };
  },

  // A11: issue_invoice POSTS, so its scenario seeds a fully configured workspace (VAT + creditor) and a
  // customer + an invoice draft, then issues. The twice-called gate then proves the invoice entry is
  // posted exactly once (§H-IDEMPOTENT on ROWS): the replay returns the same number and touches nothing.
  issue_invoice: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('set_creditor_profile', {
      creditorName: 'Conformance GmbH',
      address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    });
    const c = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Rechnung AG',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
      email: 'billing@rechnung.example',
      idempotencyKey: 'ii-contact',
    });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'ii-doc',
    });
    return { workspaceId: fx.workspaceId, invoiceId: doc.document.id, idempotencyKey: 'ii-1' };
  },

  // A11: send_invoice is the outbound step. The scenario issues an invoice, configures a local relay,
  // and confirms (P8, M15), so the first call transitions to `sent`; the replay is a clean no-op.
  send_invoice: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    // The creditor profile, exactly as `issue_invoice` above already seeds it. Without it the
    // workspace has no QR-IBAN, so the invoice this scenario mails carries NO payment part: the
    // customer cannot pay it. That used to send anyway (with "kein IBAN konfiguriert" printed on
    // the PDF as the reason for every QR failure, true or not), so the gate was proving the
    // idempotency of a send that should never have happened. `send_invoice` now refuses an invoice
    // with no payment part, which makes the missing profile here a fixture defect, not a contract
    // change to absorb.
    fx.call('set_creditor_profile', {
      creditorName: 'Conformance GmbH',
      address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    });
    const c = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Versand AG',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
      email: 'billing@versand.example',
      idempotencyKey: 'si-contact',
    });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'si-doc',
    });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'si-issue' });
    // A real transport, injected into the deps the gate calls with, so the fixture's transport is
    // VISIBLE here. This line used to be `UPDATE workspace SET email_relay = 'local'`, which reached
    // a stub that returned `{ok:true}` without sending anything: the gate was then proving the
    // idempotency of a transmission that never happened. `workspace.email_relay` names a mode, it is
    // not a transport, and nothing in the MIT core is.
    fx.deps.emailRelay = recordingRelay();
    return {
      workspaceId: fx.workspaceId,
      invoiceId: doc.document.id,
      email: 'billing@versand.example',
      confirmed: true,
      idempotencyKey: 'si-1',
    };
  },

  // --- A32, eBill issuing ----------------------------------------------------------------------
  // `set_ebill_config` asserts an absolute state (naturally idempotent, key-exempt below); the two
  // moving writes prove the delivery machine. `ebill_prepare` seeds an ISSUED invoice through A11's
  // own verbs and proves one active delivery per invoice: the second call returns the existing row and
  // writes nothing. `ebill_transmit` proves the honest OP4 degradation: with NO connector wired into
  // `fx.deps`, transmit returns `ok:true, {transmitted:false, reason:'cloud_tier'}` and touches no row,
  // so the double call is a clean no-op. The conformant-transmit path (mock connector + a PDF/A-3b
  // payload) is exercised in `test/sales/ebill.test.mjs`, not here: the gate's minimal fixture renders
  // through the real `renderInvoicePdf` (pdfaProfile null, A32-OI1 deferred), which is exactly why the
  // PDF/A-3b hard gate lives at transmit and prepare merely RECORDS the fact (spec reconciliation).
  set_ebill_config: (fx) => ({ workspaceId: fx.workspaceId, billerPid: '41000000000000000' }),

  ebill_prepare: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('set_creditor_profile', {
      creditorName: 'eBill Conformance GmbH',
      address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    });
    const c = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'eBill AG',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
      email: 'billing@ebill.example',
      idempotencyKey: 'eb-contact',
    });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'eb-doc',
    });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'eb-issue' });
    return { workspaceId: fx.workspaceId, invoiceId: doc.document.id, idempotencyKey: 'eb-1' };
  },

  ebill_transmit: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('set_creditor_profile', {
      creditorName: 'eBill Transmit GmbH',
      address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    });
    const c = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'eBill Versand AG',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
      email: 'billing@ebill-versand.example',
      idempotencyKey: 'et-contact',
    });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'et-doc',
    });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'et-issue' });
    const prepared = fx.call('ebill_prepare', { invoiceId: doc.document.id, idempotencyKey: 'et-prep' });
    return { workspaceId: fx.workspaceId, deliveryId: prepared.delivery.id, idempotencyKey: 'et-1' };
  },


  // --- A12, recurring invoices -----------------------------------------------------------------
  // The schedule is CONFIG; the money moves when the tick invokes create_document / issue_invoice
  // through the shared dispatch. So `create` proves one schedule per key, the four state-setters
  // prove absolute-state replay, and `run_due_recurring` proves the property the capability exists
  // for: the second identical tick generates NOTHING, because the first one advanced the cursor and
  // every occurrence's derived key already settled.

  create_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Serie AG', idempotencyKey: 'crs-contact' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      lines: [{ description: 'Beratung monatlich', unitPriceMinor: 200000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'crs-1',
      // D234 W2 (US-A12.7, US-A12.17): the timing, every N periods, the day in the month.
      billingTiming: 'arrears',
      intervalCount: 2,
      monthlyRule: 'last_day',
      // D234 W4 (US-A12.24): the contract terms, shown and reminded, never enforced.
      noticeDays: 30,
      minimumTermEnd: '2027-07-31',
      renewalMonths: 12,
      // D234 W5 (US-A12.38): periods one invoice bills ahead (used while recurring.prebill is on).
      prebillPeriods: 2,
    };
  },

  update_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Patch Serie AG', idempotencyKey: 'urs-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ description: 'Retainer', unitPriceMinor: 150000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'urs-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      scheduleId: created.schedule.id,
      patch: { name: 'Retainer, angepasst', notes: 'Zweite Fassung', noticeDays: 60, prebillPeriods: 3 },
      idempotencyKey: 'urs-1',
    };
  },

  pause_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Pause Serie AG', idempotencyKey: 'prs-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 100000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'prs-seed',
    });
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id };
  },

  resume_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Weiter Serie AG', idempotencyKey: 'rrs-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 100000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'rrs-seed',
    });
    fx.call('pause_recurring_schedule', { scheduleId: created.schedule.id });
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id };
  },

  end_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Ende Serie AG', idempotencyKey: 'ers-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ unitPriceMinor: 100000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'ers-seed',
    });
    // D234 W4 (US-A12.24): the end reason, a seeded code.
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id, reason: 'not_needed' };
  },

  // A TICK WITH A REAL DUE SCHEDULE, the run_due_automations shape: the anchor sits on the fixture
  // clock's own day (2026-07-16), so the first call drafts exactly one invoice and advances the
  // cursor past asOf; the second call selects nothing and writes nothing.
  run_due_recurring: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Tick Serie AG', idempotencyKey: 'rdr-contact' });
    fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ description: 'Beratung', unitPriceMinor: 200000 }],
      interval: 'monthly',
      anchorDate: '2026-07-16',
      idempotencyKey: 'rdr-seed',
    });
    // D234 W2 (US-A12.20): until today, confirmed (one period, below the warning anyway).
    return { workspaceId: fx.workspaceId, asOf: '2026-07-16T09:00:00.000Z', until: '2026-07-16', confirm: true };
  },

  // D234 W2 (US-A12.19): skip one future period with a reason; keyed, so the replay answers the same.
  skip_recurring_period: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Skip Serie AG', idempotencyKey: 'srp-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'srp-seed',
    });
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id, period: '2026-09-01', reason: 'Betriebsferien', idempotencyKey: 'srp-1' };
  },

  // D234 W3 (US-A12.16): copy a Serie for the same customer (keyed), and delete a Serie that never ran.
  duplicate_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Kopie Serie AG', idempotencyKey: 'drs-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'drs-seed',
    });
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id, anchorDate: '2026-09-01', idempotencyKey: 'drs-1' };
  },
  delete_recurring_schedule: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Probe Serie AG', idempotencyKey: 'dls-contact' });
    const created = fx.call('create_recurring_schedule', {
      contactId: c.contact.id,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000 }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'dls-seed',
    });
    return { workspaceId: fx.workspaceId, scheduleId: created.schedule.id, idempotencyKey: 'dls-1' };
  },

  // --- A13, credit notes -----------------------------------------------------------------------
  // create_credit_note derives a DRAFT from an issued invoice; the twice-called gate proves the
  // replay returns the same draft and mints no second document.
  create_credit_note: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Gutschrift AG', idempotencyKey: 'ccn-contact' });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'ccn-doc',
    });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'ccn-issue-inv' });
    return { workspaceId: fx.workspaceId, fromInvoiceId: doc.document.id, idempotencyKey: 'ccn-1' };
  },

  // issue_credit_note POSTS the mirror entry, so the twice-called gate proves §H-IDEMPOTENT on
  // ROWS: the replay returns the same G-number and the journal grows by nothing.
  issue_credit_note: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Storno AG', idempotencyKey: 'icn-contact' });
    const doc = fx.call('create_document', {
      type: 'invoice',
      contactId: c.contact.id,
      currency: 'CHF',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'icn-doc',
    });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'icn-issue-inv' });
    const cn = fx.call('create_credit_note', { fromInvoiceId: doc.document.id, idempotencyKey: 'icn-cn' });
    return { workspaceId: fx.workspaceId, creditNoteId: cn.document.id, idempotencyKey: 'icn-1' };
  },

  // --- A19 / §H-FX, exchange rates -------------------------------------------------------------
  // The rate is a DECIMAL STRING and is the price of one unit of `baseCurrency` in the workspace
  // base currency: EUR/CHF 0.9412 means 1 EUR = 0.9412 CHF. `method` names the admissible MWSTV
  // Art. 45 basis. Recording the same rate twice must leave ONE row, which is exactly what the
  // gate's double-call comparison checks.
  record_exchange_rate: (fx) => ({
    workspaceId: fx.workspaceId,
    baseCurrency: 'EUR',
    rate: '0.9412',
    asOf: '2026-07-16',
    source: 'manual',
    method: 'daily',
    provenance: 'ESTV Tageskurs Verkauf (MWSTV Art. 45 Abs. 3)',
    idempotencyKey: 'fxr-1',
  }),

  // exchange_rate_correct (G22 §11.5): a typed rate nothing used. The double call must leave ONE change row.
  exchange_rate_correct: (fx) => {
    const seeded = fx.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: '2026-07-16', source: 'manual', idempotencyKey: 'fxc-seed' });
    return { workspaceId: fx.workspaceId, rateId: seeded.rateId, rate: '0.9421', idempotencyKey: 'fxc-1' };
  },

  // --- §H-FX, the MWSTV Art. 45 Abs. 5 method lock ---------------------------------------------
  // Electing the conversion basis for a Steuerperiode (a calendar year, MWSTG Art. 34 Abs. 2). The
  // gate's double call re-asserts the SAME election, which by construction writes nothing the second
  // time: that is what makes the key exemption below a tested claim rather than a comment.
  set_fx_method: (fx) => ({ workspaceId: fx.workspaceId, method: 'daily', taxPeriod: '2026' }),

  // --- §H-FX, the ESTV/BAZG rate feed ----------------------------------------------------------
  // The payload is a REAL captured BAZG "Devisenkurse (Verkauf)" document, the series the ESTV names
  // as the MWST Tageskurs. Two currencies keep the gate's whole-database comparison cheap; what it
  // proves is the thing that matters, that a re-delivered feed import writes each rate ONCE.
  import_exchange_rates: (fx) => ({
    workspaceId: fx.workspaceId,
    payload: BAZG_DAILY_PAYLOAD,
    series: 'daily',
    currencies: ['EUR', 'USD'],
    idempotencyKey: 'imp-1',
  }),

  // US-A22.9: TILL asks itself. The feed is injected: no suite reaches the network.
  load_exchange_rates: (fx) => {
    fx.deps.rateFeed = { get: () => BAZG_DAILY_PAYLOAD };
    for (const [key, value] of [['fx.rates_load', 'on_request'], ['fx.rates_load_currencies', 'EUR, USD']]) {
      getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key, value, idempotencyKey: `load-${key}` });
    }
    return { workspaceId: fx.workspaceId, idempotencyKey: 'load-1' };
  },

  // --- A22, FX revaluation -----------------------------------------------------------------------
  // post_fx_revaluation POSTS the period-end unrealised gain/loss AND its next-period reversal, so the
  // gate's double call is doing its most valuable work: a period end revalued twice under one key must
  // leave exactly ONE revaluation entry, ONE reversal and ONE fx_revaluation run row, and the
  // comparison is against every row of every table. The setup seeds a EUR asset position booked at
  // 0.9600 and the 30.06 closing rate 0.9520, so the revaluation is a real, non-zero unrealised loss
  // rather than a no-op the double call could not tell from a broken verb.
  post_fx_revaluation: (fx) => {
    fx.call('record_exchange_rate', {
      baseCurrency: 'EUR',
      rate: '0.9520',
      asOf: '2026-06-30',
      source: 'manual',
      method: 'daily',
      idempotencyKey: 'fxrv-rate',
    });
    fx.call('post_entry', {
      date: '2026-06-15',
      source: 'manual',
      currency: 'EUR',
      fxRate: '0.9600',
      description: 'EUR-Position',
      idempotencyKey: 'fxrv-pos',
      lines: [
        { account: fx.accId('1000'), debit: 1000000 },
        { account: fx.accId('3200'), credit: 1000000 },
      ],
    });
    const { fingerprint } = fx.call('fx_revaluation', { periodEnd: '2026-06-30' });
    return { workspaceId: fx.workspaceId, periodEnd: '2026-06-30', seen: fingerprint, idempotencyKey: 'fxrv-1' };
  },
  // fx_revaluation_reverse (D129 Q2) books the MIRROR PAIR of a posted run (the Storno dated the
  // period end and its own next-day reversal), so the double call must leave exactly one Storno, one
  // Storno reversal and one run row carrying the link. The seed is the post scenario's world, posted.
  fx_revaluation_reverse: (fx) => {
    fx.call('record_exchange_rate', {
      baseCurrency: 'EUR',
      rate: '0.9520',
      asOf: '2026-06-30',
      source: 'manual',
      method: 'daily',
      idempotencyKey: 'fxrr-rate',
    });
    fx.call('post_entry', {
      date: '2026-06-15',
      source: 'manual',
      currency: 'EUR',
      fxRate: '0.9600',
      description: 'EUR-Position',
      idempotencyKey: 'fxrr-pos',
      lines: [
        { account: fx.accId('1000'), debit: 1000000 },
        { account: fx.accId('3200'), credit: 1000000 },
      ],
    });
    const posted = fx.call('post_fx_revaluation', { periodEnd: '2026-06-30', idempotencyKey: 'fxrr-post' });
    if (posted.ok !== true || posted.runId === null) throw new Error(`fx_revaluation_reverse seed: ${JSON.stringify(posted)}`);
    return { workspaceId: fx.workspaceId, runId: posted.runId, idempotencyKey: 'fxrr-1' };
  },

  // --- A38, Abgrenzungen und Rückstellungen --------------------------------------------------------
  // accrual_post POSTS a PAIR (the accrual dated period end AND its next-period reversal) in one
  // transaction, and accrual_reverse posts the mirror pair, so the double call is doing its most
  // valuable work: an accrual posted twice under one key must leave exactly TWO entries, and a Storno
  // replayed must leave exactly FOUR, compared against every row of every table. The provision verbs
  // post one entry each; a release replayed must leave ONE release row and ONE entry.
  accrual_create: (fx) => ({
    workspaceId: fx.workspaceId,
    kind: 'accrued_expense',
    periodEnd: '2026-06-30',
    amountMinor: 180000,
    contraAccount: '6500',
    description: 'Strom Juni, Rechnung im Juli',
    idempotencyKey: 'acc-create-1',
  }),
  accrual_post: (fx) => {
    const draft = fx.call('accrual_create', accrualDraft(fx, 'acc-post-seed'));
    return { workspaceId: fx.workspaceId, accrualId: draft.accrual.id, idempotencyKey: 'acc-post-1' };
  },
  accrual_reverse: (fx) => {
    const draft = fx.call('accrual_create', accrualDraft(fx, 'acc-rev-seed'));
    fx.call('accrual_post', { accrualId: draft.accrual.id, idempotencyKey: 'acc-rev-post' });
    return { workspaceId: fx.workspaceId, accrualId: draft.accrual.id, reason: 'Rechnung kam doch im Juni', idempotencyKey: 'acc-rev-1' };
  },
  accrual_update: (fx) => {
    const draft = fx.call('accrual_create', accrualDraft(fx, 'acc-upd-seed'));
    return { workspaceId: fx.workspaceId, accrualId: draft.accrual.id, amountMinor: 123_400, description: 'Beispielbetrag angepasst', idempotencyKey: 'acc-upd-1' };
  },
  accrual_discard: (fx) => {
    const draft = fx.call('accrual_create', accrualDraft(fx, 'acc-disc-seed'));
    return { workspaceId: fx.workspaceId, accrualId: draft.accrual.id, reason: 'doppelt erfasst', idempotencyKey: 'acc-disc-1' };
  },
  provision_create: (fx) => ({
    workspaceId: fx.workspaceId,
    reason: 'garantie',
    periodEnd: '2026-06-30',
    amountMinor: 500000,
    provisionAccount: '2330',
    expenseAccount: '6800',
    description: 'Garantiefälle Halbjahr 2026',
    idempotencyKey: 'prov-create-1',
  }),
  provision_post: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-post-seed'));
    return { workspaceId: fx.workspaceId, provisionId: draft.provision.id, idempotencyKey: 'prov-post-1' };
  },
  provision_release: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-rel-seed'));
    fx.call('provision_post', { provisionId: draft.provision.id, idempotencyKey: 'prov-rel-post' });
    return {
      workspaceId: fx.workspaceId,
      provisionId: draft.provision.id,
      date: '2026-07-10',
      amountMinor: 200000,
      targetAccount: '6800',
      idempotencyKey: 'prov-rel-1',
    };
  },
  provision_reverse: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-rev-seed'));
    fx.call('provision_post', { provisionId: draft.provision.id, idempotencyKey: 'prov-rev-post' });
    return { workspaceId: fx.workspaceId, provisionId: draft.provision.id, reason: 'Fall erledigt', idempotencyKey: 'prov-rev-1' };
  },
  provision_release_reverse: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-rr-seed'));
    fx.call('provision_post', { provisionId: draft.provision.id, idempotencyKey: 'prov-rr-post' });
    const release = fx.call('provision_release', {
      provisionId: draft.provision.id,
      date: '2026-07-10',
      amountMinor: 200000,
      targetAccount: '6800',
      idempotencyKey: 'prov-rr-rel',
    });
    return { workspaceId: fx.workspaceId, releaseId: release.releaseId, reason: 'zu früh aufgelöst', idempotencyKey: 'prov-rr-1' };
  },
  provision_update: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-upd-seed'));
    return { workspaceId: fx.workspaceId, provisionId: draft.provision.id, amountMinor: 432_100, idempotencyKey: 'prov-upd-1' };
  },
  provision_discard: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-disc-seed'));
    return { workspaceId: fx.workspaceId, provisionId: draft.provision.id, reason: 'doppelt erfasst', idempotencyKey: 'prov-disc-1' };
  },

  // --- A14, payments and matching ----------------------------------------------------------------
  // These three verbs are the settlement half of the money path, so the gate's double-call is doing
  // its most valuable work here: a payment recorded twice under one key must leave ONE payment, ONE
  // allocation and ONE journal entry, and the comparison is against every row of every table.
  //
  // Each write also carries an explicit `intent` (owner decision P9). That is not ceremony for the
  // gate's benefit: it is the contract, and a scenario that could omit it would mean the contract
  // was not really there.

  // THE WRITE SHAPE THIS INCREMENT ADDS (A14's `dunning_fee` allocation target, closing the gap
  // recorded in A15 §4 per D59): one `record_payment` call allocates against a `documentId` AND a
  // `dunningItemId` together, so a customer paying the invoice plus its own booked Mahngebühr closes
  // both in a SINGLE posting instead of the invoice alone. The seed books a real level-1 fee through
  // A15's own verbs (never faked into the tables directly), so the gate's double-call proves the
  // WHOLE shape: one payment, two allocation rows, one balanced entry, replayed exactly once.
  record_payment: (fx) => {
    const documentId = seedOverdueInvoice(fx, 'rp');
    fx.call('set_dunning_config', {
      levels: [
        {
          level: 1,
          daysOverdue: 10,
          feeMinor: 3000,
          bookFee: true,
          feeIncomeAccountId: fx.accId('3200'),
          showInterest: true,
          interestBp: 500,
        },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'rp-dunning-cfg',
    });
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'rp-dunning-propose' });
    const issued = fx.call('issue_dunning_run', {
      runId: proposed.runId,
      confirmed: true,
      idempotencyKey: 'rp-dunning-issue',
    });
    const item = issued.items.find((i) => i.documentId === documentId);
    return {
      workspaceId: fx.workspaceId,
      direction: 'incoming',
      date: '2026-07-16',
      // The canonical invoice (net CHF 1'000.00 plus 8.1% MWST 81.00 = gross CHF 1'081.00) plus its
      // own booked Mahngebühr, CHF 30.00.
      amountMinor: 108100 + 3000,
      bankAccountId: fx.accId('1020'),
      allocations: [
        { documentId, amountMinor: 108100 },
        { dunningItemId: item.id, amountMinor: 3000 },
      ],
      intent: 'post_payment',
      idempotencyKey: 'rp-1',
    };
  },

  // A Guthaben parked by an over-payment, then allocated to a second open invoice. `allocate_payment`
  // posts NO entry (the money was booked when it arrived), so the replay comparison here is about
  // the allocation rows and the derived document statuses, not about the journal.
  allocate_payment: (fx) => {
    const first = issuedInvoice(fx, 'ap1');
    // The SAME customer's second open invoice (D80's X1 guard refuses a Guthaben parked for one
    // counterparty being allocated to a different one's document, and this scenario's own comment
    // is exactly that: "a Guthaben parked by an over-payment, then allocated to a second open
    // invoice", not a stranger's).
    const second = issuedInvoice(fx, 'ap2', first.contactId);
    const paid = fx.call('record_payment', {
      direction: 'incoming',
      date: '2026-03-01',
      amountMinor: 130000,
      bankAccountId: fx.accId('1020'),
      counterpartyId: first.contactId,
      allocations: [{ documentId: first.id, amountMinor: 108100 }],
      intent: 'post_payment',
      idempotencyKey: 'ap-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      paymentId: paid.paymentId,
      allocations: [{ documentId: second.id, amountMinor: 21900 }],
      intent: 'allocate_payment',
      idempotencyKey: 'ap-1',
    };
  },

  // US-A14.28: posts no entry either; the replay is compared on the one mirrored allocation row and the reopened invoice.
  release_payment_allocation: (fx) => {
    const inv = issuedInvoice(fx, 'rpa');
    const paid = fx.call('record_payment', {
      direction: 'incoming',
      date: '2026-03-01',
      amountMinor: 108100,
      bankAccountId: fx.accId('1020'),
      allocations: [{ documentId: inv.id, amountMinor: 108100 }],
      intent: 'post_payment',
      idempotencyKey: 'rpa-seed',
    });
    const { payment } = fx.call('get_payment', { paymentId: paid.paymentId });
    return {
      workspaceId: fx.workspaceId,
      allocationId: payment.allocations[0].id,
      reason: 'Falsche Rechnung',
      intent: 'release_allocation',
      idempotencyKey: 'rpa-1',
    };
  },

  reverse_payment: (fx) => {
    const inv = issuedInvoice(fx, 'rv');
    const paid = fx.call('record_payment', {
      direction: 'incoming',
      date: '2026-03-01',
      amountMinor: 108100,
      bankAccountId: fx.accId('1020'),
      allocations: [{ documentId: inv.id, amountMinor: 108100 }],
      intent: 'post_payment',
      idempotencyKey: 'rv-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      paymentId: paid.paymentId,
      date: '2026-03-02',
      intent: 'reverse_payment',
      idempotencyKey: 'rv-1',
    };
  },

  set_write_off_threshold: (fx) => ({
    workspaceId: fx.workspaceId,
    thresholdMinor: 250,
    idempotencyKey: 'wot-1',
  }),

  // --- A16, where the aging buckets cut ----------------------------------------------------------
  // A view setting, not money: the boundaries re-partition the same receivables total and can never
  // change it. It still earns a real scenario, because the row it writes carries an `updated_at` and
  // a `boundaries_days_json`, and the gate's whole-database comparison is what proves a repeat call
  // under the same key rewrites NEITHER. Counting rows here would have proved nothing: `workspace_id`
  // is the PRIMARY KEY of `aging_bucket_config`, so "one row" is what the table's own constraint
  // guarantees, not what the idempotency logic does.
  // A16 US-A16.15: the note is a task on the contact; the scenario takes both fields, so the task carries a due day.
  open_items_followup: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Beispiel Nachfassen AG', idempotencyKey: 'oif-seed' });
    return { workspaceId: fx.workspaceId, customerId: c.contact.id, note: 'Zahlt nach dem Umbau', followUpOn: '2026-08-14', idempotencyKey: 'oif-1' };
  },
  set_aging_bucket_config: (fx) => ({
    workspaceId: fx.workspaceId,
    boundariesDays: [30, 60, 90],
    idempotencyKey: 'sabc-1',
  }),

  // --- A15, Mahnwesen ----------------------------------------------------------------------------
  // The three run verbs share one world: an issued invoice due 2026-06-01, which is 45 days overdue
  // at the fixture clock (2026-07-16), so it proposes at level 1 under the shipped 10/20/30
  // thresholds. The config scenario books no fee on purpose (and MAY not demand one unbooked: a
  // positive fee without bookFee is refused since the C6 remediation): the double-call is then a
  // pure row-shape assertion, and the fee's money path is proven by A15's own suites where the
  // posted entry can be inspected rather than merely diffed.
  set_dunning_config: (fx) => ({
    workspaceId: fx.workspaceId,
    levels: [
      { level: 1, daysOverdue: 10, feeMinor: 0, showInterest: true, interestBp: 500 },
      { level: 2, daysOverdue: 20, feeMinor: 0 },
      { level: 3, daysOverdue: 30, feeMinor: 0 },
    ],
    idempotencyKey: 'sdc-1',
  }),

  propose_dunning_run: (fx) => {
    seedOverdueInvoice(fx, 'pdr');
    return { workspaceId: fx.workspaceId, idempotencyKey: 'pdr-1' };
  },

  // D161.3: a proposed run is discarded whole and its day freed; the keyed replay answers the stored
  // result and touches nothing.
  discard_dunning_run: (fx) => {
    seedOverdueInvoice(fx, 'ddr');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'ddr-propose' });
    return { workspaceId: fx.workspaceId, runId: proposed.runId, idempotencyKey: 'ddr-1' };
  },

  // D344: more time on an issued, overdue invoice. The double call proves it on ROWS: one agreement.
  extend_invoice_due_date: (fx) => {
    const documentId = seedOverdueInvoice(fx, 'eid');
    return { workspaceId: fx.workspaceId, documentId, newDueDate: '2026-08-15', reason: 'Telefonisch vereinbart', idempotencyKey: 'eid-1' };
  },

  // D344: an amount held back noted and ended (one row each on a double call).
  record_held_back: (fx) => ({
    workspaceId: fx.workspaceId, documentId: seedOverdueInvoice(fx, 'hbr'), amountMinor: 500, reasonCode: 'quality', idempotencyKey: 'hbr-1',
  }),
  settle_held_back: (fx) => {
    const documentId = seedOverdueInvoice(fx, 'hbs');
    const { heldBack } = fx.call('record_held_back', { documentId, amountMinor: 500, reasonCode: 'quality', idempotencyKey: 'hbs-record' });
    return { workspaceId: fx.workspaceId, heldBackId: heldBack.heldBackId, outcome: 'accepted', idempotencyKey: 'hbs-1' };
  },

  // D344: one reminder of a proposal changed, and one taken out (one row each on a double call).
  dunning_run_edit: (fx) => {
    const documentId = seedOverdueInvoice(fx, 'dre');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'dre-propose' });
    const { debtorId } = proposed.items.find((i) => i.documentId === documentId);
    return { workspaceId: fx.workspaceId, runId: proposed.runId, debtorId, letterText: 'Bitte melde dich bei Fragen.', idempotencyKey: 'dre-1' };
  },
  dunning_run_exclude: (fx) => {
    const documentId = seedOverdueInvoice(fx, 'drx');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'drx-propose' });
    return { workspaceId: fx.workspaceId, runId: proposed.runId, documentId, idempotencyKey: 'drx-1' };
  },

  issue_dunning_run: (fx) => {
    seedOverdueInvoice(fx, 'idr');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'idr-propose' });
    return { workspaceId: fx.workspaceId, runId: proposed.runId, confirmed: true, idempotencyKey: 'idr-1' };
  },

  // D169: a fee-bearing run is issued, and the double call proves the reverse on ROWS: one mirror,
  // the memo replayed, nothing written twice.
  dunning_fee_reverse: (fx) => {
    seedOverdueInvoice(fx, 'dfr');
    fx.call('set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3600') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'dfr-cfg',
    });
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'dfr-propose' });
    fx.call('issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'dfr-issue' });
    return { workspaceId: fx.workspaceId, runId: proposed.runId, reason: 'Gebühr erlassen', idempotencyKey: 'dfr-1' };
  },

  send_dunning_run: (fx) => {
    seedOverdueInvoice(fx, 'sdr');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'sdr-propose' });
    fx.call('issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'sdr-issue' });
    // The same visible-transport rule as `send_invoice`: a mode is not a transport.
    fx.deps.emailRelay = recordingRelay();
    return { workspaceId: fx.workspaceId, runId: proposed.runId, confirmed: true, idempotencyKey: 'sdr-1' };
  },

  // D254 item 5: an issued run's letter, downloaded and mailed by a person, is marked posted. The double call
  // proves it on ROWS: one posting row per item, the memo replayed, nothing written twice. A PERSON's act (the
  // engine refuses a governed seat human_only), so the call runs as the Studio seat.
  mark_dunning_letter_posted: (fx) => {
    seedOverdueInvoice(fx, 'mdp');
    const proposed = fx.call('propose_dunning_run', { idempotencyKey: 'mdp-propose' });
    fx.call('issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'mdp-issue' });
    const run = fx.call('get_dunning_run', { runId: proposed.runId });
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, runId: proposed.runId, debtorId: run.debtors[0].debtorId, idempotencyKey: 'mdp-1' };
  },

  // --- A19, bank accounts ------------------------------------------------------------------------
  // Master data, except for the one verb that is not: `set_bank_opening_balance` POSTS, which is why
  // it is the only one of the four whose double-call is a money assertion rather than a row-shape one.
  //
  // A19's `bankAccountId` is a `bank_account` row and NOT A14's field of the same name (which means
  // the ledger account money moved on). The ledger link here is `ledgerAccountId`, and every scenario
  // below passes fx.accId('1020'), the seeded Bankkonto, through that field and no other.

  // The IBAN is a real, structurally valid Swiss IBAN: it passes ISO 7064 mod-97-10 (verified against
  // `core/setup/iban.ts`, the repo's one validator) and its IID 00762 sits OUTSIDE the SIX QR-IID
  // range 30000 to 31999, so it registers as a plain IBAN and not a receive-only QR-IBAN.
  create_bank_account: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'PostFinance Geschäft',
    iban: 'CH93 0076 2011 6238 5295 7',
    currency: 'CHF',
    ledgerAccountId: fx.accId('1020'),
    idempotencyKey: 'cba-1',
  }),

  update_bank_account: (fx) => ({
    workspaceId: fx.workspaceId,
    bankAccountId: bankAccount(fx, 'uba'),
    name: 'PostFinance Haupt',
    idempotencyKey: 'uba-1',
  }),

  // The only A19 verb that touches the ledger, so this is where §H-IDEMPOTENT actually bites: a
  // replay must move the ledger ZERO times, and the gate asserts that on the ROWS rather than on the
  // returned entry id (a verb that hands back the right id while posting a second entry is exactly
  // the bug worth catching). 9100 Eröffnungsbilanz is NOT in A01's core seed and A19 refuses to
  // invent it, so the scenario creates it first: without it the verb correctly answers `needs_account`
  // and the first call never succeeds.
  //
  // Note this pins REPLAY under the SAME key. The separate `opening_balance_already_set` guard, which
  // refuses a SECOND opening balance under a DIFFERENT key, is a distinct property and is not what
  // the double-call exercises.
  set_bank_opening_balance: (fx) => {
    openingBalanceAccount(fx, 'sbob');
    return {
      workspaceId: fx.workspaceId,
      bankAccountId: bankAccount(fx, 'sbob'),
      amountMinor: 1250000,
      currency: 'CHF',
      date: '2026-01-01',
      idempotencyKey: 'sbob-1',
    };
  },

  archive_bank_account: (fx) => ({
    workspaceId: fx.workspaceId,
    bankAccountId: bankAccount(fx, 'aba'),
    idempotencyKey: 'aba-1',
  }),

  // US-A11.36: which of the company's own accounts new invoices in a currency are paid into.
  // Writing it is a person's act (human-only setting), so the call runs as the Studio seat.
  set_invoice_account: (fx) => {
    const bankAccountId = bankAccount(fx, 'sia');
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, bankAccountId, currency: 'CHF', idempotencyKey: 'sia-1' };
  },

  // --- A21, QR incoming matching ---------------------------------------------------------------
  // The queue write posts nothing, so its double call proves only the row dedupe; the money bites
  // in `apply_qr_match`, whose replay must move the ledger ZERO times, and in `override_qr_match`,
  // whose replay must reverse the payment exactly once. The credit's reference is DERIVED from the
  // issued invoice's number through the same `buildQrrReference` A11 issues with, because a
  // hand-typed 27-digit literal would be the exact typo the mod-10 check exists to catch.
  record_incoming_credit: (fx) => ({
    workspaceId: fx.workspaceId,
    bankAccountId: bankAccount(fx, 'ric'),
    amountMinor: 108100,
    valueDate: '2026-03-01',
    payerName: 'Zahler AG',
    idempotencyKey: 'ric-1',
  }),

  apply_qr_match: (fx) => {
    const credit = qrCredit(fx, 'aqm');
    return {
      workspaceId: fx.workspaceId,
      creditId: credit.creditId,
      invoiceId: credit.invoiceId,
      mode: 'full',
      confirmed: true,
      idempotencyKey: 'aqm-1',
    };
  },

  override_qr_match: (fx) => {
    const credit = qrCredit(fx, 'oqm');
    fx.call('apply_qr_match', {
      creditId: credit.creditId,
      invoiceId: credit.invoiceId,
      mode: 'full',
      confirmed: true,
      idempotencyKey: 'oqm-apply',
    });
    return {
      workspaceId: fx.workspaceId,
      creditId: credit.creditId,
      action: 'unmatch',
      confirmed: true,
      idempotencyKey: 'oqm-1',
    };
  },

  set_qr_auto_apply: (fx) => ({
    workspaceId: fx.workspaceId,
    autoApply: true,
    idempotencyKey: 'sqaa-1',
  }),

  // --- A20, camt reconciliation -------------------------------------------------------------------
  // `import_camt`'s double call proves the statement dedupe (Stmt/Id + ElctrncSeqNb), not a posting:
  // the fee entry it carries stays unmatched until `create_entry_for_txn` books it. `confirm_match`
  // settles a DBIT against a POSTED vendor bill for the exact payable, so the replay proves A14's own
  // idempotency through the delegation rather than a second copy of it. `create_entry_for_txn` posts
  // a balanced two-leg entry via A02 and its replay must move the ledger ZERO times.
  import_camt: (fx) => {
    const bankAccountId = bankAccount(fx, 'ic');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    return {
      workspaceId: fx.workspaceId,
      bankAccountId,
      xml: camtFixtureXml({ statementId: 'IC-STMT', iban, entryRef: 'IC-NTRY', amountMinor: 4000, creditDebit: 'DBIT' }),
      idempotencyKey: 'ic-1',
    };
  },

  // A36 §4.7 (D150): two day-end statements dropped in REVERSE number order, one file each: the pass
  // sorts them, imports both, and the replay of the call key writes nothing (each statement also has
  // its own content key, so even a new call key would import nothing twice).
  import_camt_files: (fx) => {
    const bankAccountId = bankAccount(fx, 'icf');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    const day = (seqNb, date, minor) => dayEndXml({ statementId: `ICF-${seqNb}`, seqNb, iban, date, openingMinor: minor, closingMinor: minor });
    return {
      workspaceId: fx.workspaceId,
      bankAccountId,
      files: [
        { name: 'tag-2.xml', xml: day('2', '2026-03-03', 50000) },
        { name: 'tag-1.xml', xml: day('1', '2026-03-02', 50000) },
      ],
      idempotencyKey: 'icf-1',
    };
  },

  // D178 (A20 §11.4): the one statement door, driven on its CSV path with a mapping, so the double call
  // proves the whole chain idempotent on rows: the statement, its two lines, their facts and the saved
  // mapping are written once; the replay answers the memo and writes nothing (each line also carries its
  // own content key, so a new call key would import nothing twice either).
  import_bank_statement: (fx) => ({
    workspaceId: fx.workspaceId,
    bankAccountId: bankAccount(fx, 'ibs'),
    content: 'Datum;Text;Betrag\n02.03.2026;Kaffeebar Lindenplatz;-4.50\n03.03.2026;Zinsgutschrift;0.35\n',
    fileName: 'auszug.csv',
    mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
    idempotencyKey: 'ibs-1',
  }),

  // D178 point 19 (owner): a CSV line of the same day and amount as a camt line is imported FLAGGED; the
  // person answers "Kein Duplikat". One decision row; the replay writes nothing new.
  resolve_possible_duplicate: (fx) => {
    const camtLine = importedPartyLine(fx, 'rpd', 4500, 'DBIT');
    const day = fx.deps.store.db.prepare('SELECT booking_date AS d FROM bank_txn WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, camtLine.bankTxnId).d;
    const [y, m, dd] = day.split('-');
    fx.call('import_bank_statement', {
      bankAccountId: camtLine.bankAccountId,
      content: `Datum;Text;Betrag\n${dd}.${m}.${y};Papeterie Lindenhof;-45.00\n`,
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: 'rpd-csv',
    });
    const flagged = fx.deps.store.db.prepare('SELECT bank_txn_id AS id FROM bank_txn_possible_duplicate WHERE workspace_id = ?').get(fx.workspaceId).id;
    return { workspaceId: fx.workspaceId, bankTxnId: flagged, decision: 'distinct', otherBankTxnId: camtLine.bankTxnId, idempotencyKey: 'rpd-1' };
  },

  // D185, the settlement socket: the template is one upserted row plus one history row; the replay writes
  // nothing new. The import books a sale and a fee (two entries, two settlement_event rows) and skips the
  // payout; the double call proves it idempotent on rows (and a new key would book nothing either: every
  // event is held by its external id).
  set_settlement_template: (fx) => ({
    workspaceId: fx.workspaceId,
    system: 'Musterplattform',
    processor: 'Beispielzahl',
    clearingAccountId: settlementClearing(fx, 'sst'),
    kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null } },
    idempotencyKey: 'sst-1',
  }),
  // A43 §2: the table mapping of one source, saved from the mapping and the headers it was made for.
  set_settlement_table_mapping: (fx) => ({
    workspaceId: fx.workspaceId,
    system: 'Musterplattform',
    processor: 'Beispielzahl',
    mapping: { columns: { id: 'Beleg', day: 'Datum', amount: 'Betrag', fee: 'Gebühr' }, dateFormat: 'dd.mm.yyyy', decimalSeparator: ',', vat: { mode: 'from_template' } },
    headers: ['Beleg', 'Datum', 'Betrag', 'Gebühr'],
    idempotencyKey: 'sstm-1',
  }),
  import_settlement: (fx) => {
    pinImportBooks(fx, 'ist');
    fx.call('set_settlement_template', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      clearingAccountId: settlementClearing(fx, 'ist'),
      kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null }, processing_fee: { action: 'book', accountId: fx.accId('6900'), taxCode: null } },
      idempotencyKey: 'ist-tpl',
    });
    return {
      workspaceId: fx.workspaceId,
      settlement: {
        schema: 'till-settlement/v1',
        source: { system: 'Musterplattform', processor: 'Beispielzahl' },
        events: [
          { id: 'evt-sale-1', kind: 'sale', day: '2026-03-02', currency: 'CHF', amount: 42.5, net: 42.5, vat: null, description: 'Kursbuchung' },
          { id: 'evt-fee-1', kind: 'processing_fee', day: '2026-03-02', currency: 'CHF', amount: '-1.35', net: '-1.35', vat: null },
          { id: 'evt-payout-1', kind: 'bank_payout', day: '2026-03-03', currency: 'CHF', amount: -41.15, net: -41.15, vat: null },
        ],
      },
      idempotencyKey: 'ist-1',
    };
  },

  // D198, the settlement feed. The source is a PERSON's act (human-only), so it runs as the Studio seat (the
  // owner). D213 R2: the token is named by REFERENCE (an invented 1Password path), never carried: the save keeps
  // the reference and reads no vault, and the double call proves the replay writes nothing new. The pull
  // scenario below still saves a literal token, the person's other path.
  set_settlement_source: (fx) => {
    fx.deps.actor = 'studio';
    fx.deps.settlementFeed = memorySettlementFeed(settlementFeedDoc());
    return {
      workspaceId: fx.workspaceId,
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      baseUrl: 'https://plattform.example',
      fromDate: '2026-03-01',
      feedTokenRef: 'op://Beispieltresor/Musterplattform Feed/token',
      idempotencyKey: 'sss-1',
    };
  },
  pull_settlement: (fx) => {
    pinImportBooks(fx, 'pls');
    seedSettlementFeed(fx, 'pls');
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: 'pls-1' };
  },

  // D216 W3: a payout of 0.00 booked with all its parts. The invented sale and fee are observed by an import that
  // leaves them to their payout (the default breakdown), and the payout's plan is read for its digest. The double
  // call proves the replay books nothing twice.
  book_settlement_payout: (fx) => {
    const clearing = settlementClearing(fx, 'bsp');
    const kinds = (action) => ({ sale: action === 'book' ? { action, accountId: fx.accId('3400'), taxCode: null } : { action }, processing_fee: action === 'book' ? { action, accountId: fx.accId('6900'), taxCode: null } : { action } });
    // Under the default (breakdown) the import observes the events and books none of them (with_payout).
    fx.call('set_settlement_template', { system: 'Musterplattform', processor: 'Beispielzahl', clearingAccountId: clearing, kinds: kinds('book'), idempotencyKey: 'bsp-tpl-1' });
    fx.call('import_settlement', {
      settlement: {
        schema: 'till-settlement/v1',
        source: { system: 'Musterplattform', processor: 'Beispielzahl' },
        events: [
          { id: 'bsp-sale-1', kind: 'sale', day: '2026-03-02', currency: 'CHF', amount: '5.00', net: '5.00', vat: null, refs: { payoutId: 'bsp-po-1' } },
          { id: 'bsp-fee-1', kind: 'processing_fee', day: '2026-03-02', currency: 'CHF', amount: '-5.00', net: '-5.00', vat: null, refs: { payoutId: 'bsp-po-1' } },
          { id: 'bsp-payout-1', kind: 'bank_payout', day: '2026-03-03', currency: 'CHF', amount: '0.00', net: '0.00', vat: null, refs: { payoutId: 'bsp-po-1' } },
        ],
      },
      idempotencyKey: 'bsp-imp',
    });
    const open = fx.call('settlement_open_payouts', {});
    const plan = open.payouts?.find((p) => p.payoutEventId === 'bsp-payout-1')?.plan;
    return {
      workspaceId: fx.workspaceId,
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      payoutEventId: 'bsp-payout-1',
      planSha256: plan?.planSha256 ?? '0'.repeat(64),
      idempotencyKey: 'bsp-1',
    };
  },

  // D198 re-cut R6: a PERSON's resolution of an observed event (human-only, so the Studio seat). The pull
  // observes the invented sale; not_test is the test track, which needs no booking state. The double call
  // proves the replay writes nothing new.
  resolve_settlement_event: (fx) => {
    seedSettlementFeed(fx, 'rse');
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: 'rse-pull' });
    fx.deps.actor = 'studio';
    return {
      workspaceId: fx.workspaceId,
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      eventId: 'feed-sale-1',
      resolution: 'not_test',
      reason: 'Echter Verkauf, kein Test (erfunden)',
      idempotencyKey: 'rse-1',
    };
  },

  // A42: a person ignores an invented feed event in the Umsatz review (it need not be imported yet). The double
  // call proves the replay writes nothing new.
  set_settlement_event_ignored: (fx) => {
    seedSettlementFeed(fx, 'ssi');
    fx.deps.actor = 'studio';
    return {
      workspaceId: fx.workspaceId,
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      eventId: 'feed-sale-1',
      ignored: true,
      reason: 'Testkauf (erfunden)',
      idempotencyKey: 'ssi-1',
    };
  },

  // A43 §2a: the feed's invented sale is on the books, and a file read as a table shows another one, so it waits.
  state_settlement_reading: (fx) => ({ ...secondReading(fx, 'ssr'), answer: 'beside', reason: 'Zweiter Laden (erfunden)', idempotencyKey: 'ssr-1' }),
  answer_settlement_rows: (fx) => {
    const source = secondReading(fx, 'asr');
    fx.call('state_settlement_reading', { ...source, answer: 'never', idempotencyKey: 'asr-state' });
    return { ...source, answer: 'take_in', ids: ['asr-file-sale'], reason: 'Fehlte im Feed (erfunden)', idempotencyKey: 'asr-1' };
  },

  answer_settlement_sale: (fx) => ({ ...numberedSale(fx, 'ass'), answer: 'own', reason: 'Nummer des Ladens (erfunden)', idempotencyKey: 'ass-1' }),
  book_settlement_sales: (fx) => {
    const { eventIds: _ids, ...source } = pairedSale(fx, 'bss');
    fx.call('state_settlement_pair', { ...source, others: [{ system: 'Musterplattform', processor: 'Beispielzahl' }], answer: 'payments', book: false, idempotencyKey: 'bss-state' });
    return { ...source, what: 'sales', expect: { events: 1, amountMinor: 4250 }, idempotencyKey: 'bss-1' };
  },
  state_settlement_pair: (fx) => {
    const { eventIds: _ids, ...source } = pairedSale(fx, 'ssp');
    return { ...source, others: [{ system: 'Musterplattform', processor: 'Beispielzahl' }], answer: 'payments', reason: 'Zeigt die Kartenzahlungen (erfunden)', idempotencyKey: 'ssp-1' };
  },
  state_settlement_numbers: (fx) => {
    const { eventIds: _ids, ...source } = numberedSale(fx, 'ssn');
    return { ...source, answer: 'own_numbers', reason: 'Nummern des Ladens (erfunden)', idempotencyKey: 'ssn-1' };
  },

  // D178 (A20 §11.3): one mapping row per Bankkonto, upserted; the replay writes nothing new.
  set_bank_csv_mapping: (fx) => ({
    workspaceId: fx.workspaceId,
    bankAccountId: bankAccount(fx, 'sbcm'),
    mapping: { columns: { bookingDate: 'Buchungsdatum', debit: 'Belastung', credit: 'Gutschrift' }, dateFormat: 'dd.mm.yyyy' },
    idempotencyKey: 'sbcm-1',
  }),

  confirm_match: (fx) => {
    const vendorBillId = postedVendorBill(fx, 'cm');
    const bankAccountId = bankAccount(fx, 'cm');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    const imported = fx.call('import_camt', {
      bankAccountId,
      xml: camtFixtureXml({ statementId: 'CM-STMT', iban, entryRef: 'CM-NTRY', amountMinor: 108100, creditDebit: 'DBIT' }),
      idempotencyKey: 'cm-import',
    });
    const listed = fx.call('list_reconciliation', { statementId: imported.statementId });
    const row = listed.unmatched.find((t) => t.entryRef === 'CM-NTRY');
    return {
      workspaceId: fx.workspaceId,
      bankTxnId: row.bankTxnId,
      vendorBillId,
      idempotencyKey: 'cm-1',
    };
  },

  create_entry_for_txn: (fx) => {
    const bankAccountId = bankAccount(fx, 'ce');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    const imported = fx.call('import_camt', {
      bankAccountId,
      xml: camtFixtureXml({ statementId: 'CE-STMT', iban, entryRef: 'CE-NTRY', amountMinor: 500, creditDebit: 'DBIT' }),
      idempotencyKey: 'ce-import',
    });
    const listed = fx.call('list_reconciliation', { statementId: imported.statementId });
    const row = listed.unmatched.find((t) => t.entryRef === 'CE-NTRY');
    return {
      workspaceId: fx.workspaceId,
      bankTxnId: row.bankTxnId,
      contraAccountId: fx.accId('6500'),
      idempotencyKey: 'ce-1',
    };
  },

  // --- A36, live bank feed --------------------------------------------------------------------
  // `review_bank_txn` is a pure signal: it writes only its idempotency memo (no ledger row), so its
  // replay must move the database ZERO times beyond the memo. `set_camt_matching` upserts one config
  // row; its replay writes nothing new. Both prove idempotency-on-rows through the memo, not a stored
  // effect.
  review_bank_txn: (fx) => {
    const bankAccountId = bankAccount(fx, 'rbt');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    const imported = fx.call('import_camt', {
      bankAccountId,
      xml: camtFixtureXml({ statementId: 'RBT-STMT', iban, entryRef: 'RBT-NTRY', amountMinor: 9999, creditDebit: 'DBIT' }),
      idempotencyKey: 'rbt-import',
    });
    const listed = fx.call('list_reconciliation', { statementId: imported.statementId });
    const row = listed.unmatched.find((t) => t.entryRef === 'RBT-NTRY');
    return { workspaceId: fx.workspaceId, bankTxnId: row.bankTxnId, idempotencyKey: 'rbt-1' };
  },

  set_camt_matching: (fx) => ({
    workspaceId: fx.workspaceId,
    valueDateWindowDays: 3,
    reviewThreshold: 'high',
    idempotencyKey: 'scm-1',
  }),

  // --- A39, the bank inbox ------------------------------------------------------------------------
  // Every decision verb runs on a line a real camt import brought in. `book_bank_line` books a fee
  // debit to TWO accounts BY A BUCHUNGSREGEL (D175): the rule's asked leg carries Vorsteuer through A06
  // exactly as a manual journal line, its rest leg takes the other 10.00, and the whole entry runs through
  // a Durchlaufkonto, so the rule target is expanded, validated and posted as ONE `accounts` entry. Its
  // replay must post ZERO further entries or lines. `reopen_bank_line` reverses a real booking and its
  // replay must reverse nothing twice. `ignore_bank_line` writes one link and its decision. None of them
  // may move another tenant's rows.
  book_bank_line: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const via = fx.call('create_account', { number: '1095', name: 'Durchlaufkonto Karten', type: 'asset', idempotencyKey: 'bbl-via' }).accountId;
    const line = importedPartyLine(fx, 'bbl', 5000, 'DBIT');
    // D177 (A39 §16.1): a third leg is COMPUTED from the line (1/10 of 50.00 = 5.00, no ask), so the
    // double call also drives the factor expansion: 40.00 asked, 5.00 computed, 5.00 the rest.
    const rule = fx.call('set_bank_standard', {
      bankTxnId: line.bankTxnId,
      label: 'Papeterie',
      viaAccountId: via,
      legs: [
        { accountId: fx.accId('6500'), taxCode: 'VST-M', amount: { kind: 'ask', label: 'Material' } },
        { accountId: fx.accId('6900'), taxCode: null, amount: { kind: 'factor', label: 'Gebühr', num: 1, den: 10, explain: { feeBp: 1000 } } },
        { accountId: fx.accId('6800'), taxCode: null, amount: { kind: 'rest' } },
      ],
      idempotencyKey: 'bbl-rule',
    }).standard;
    return {
      workspaceId: fx.workspaceId,
      bankTxnId: line.bankTxnId,
      target: { kind: 'rule', standardId: rule.id, asks: { 0: 4000 } },
      text: 'Kartenzahlung Büromaterial',
      idempotencyKey: 'bbl-1',
    };
  },

  // A42 section 19: a bank line of 41.15 from the provider's known payer, the day before the pulled payout's arrival,
  // is offered that payout; a person says it is no payout. One row, no entry; the replay writes nothing new.
  answer_bank_line_payout: (fx) => {
    seedSettlementFeed(fx, 'abp');
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: 'abp-pull' });
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'settlement.payout_payers', value: 'Papeterie Lindenhof AG', reason: 'conformance', idempotencyKey: 'abp-payer' });
    const line = importedPartyLine(fx, 'abp', 4115, 'CRDT');
    return { workspaceId: fx.workspaceId, bankTxnId: line.bankTxnId, answer: 'none', idempotencyKey: 'abp-1' };
  },

  // D176 (A39 §15.3): the line follows a "Nicht buchen" Buchungsregel, so the decision records the rule.
  ignore_bank_line: (fx) => {
    const line = importedPartyLine(fx, 'ibl', 7000, 'DBIT');
    const rule = fx.call('set_bank_standard', {
      bankTxnId: line.bankTxnId,
      outcome: 'ignore',
      ignoreReason: 'booked_elsewhere',
      ignoreNote: 'über das Verrechnungskonto gebucht',
      idempotencyKey: 'ibl-rule',
    }).standard;
    return {
      workspaceId: fx.workspaceId,
      bankTxnId: line.bankTxnId,
      reason: 'booked_elsewhere',
      note: 'über das Verrechnungskonto gebucht',
      standardId: rule.id,
      idempotencyKey: 'ibl-1',
    };
  },

  // N01 (US-N01.6): two real imported lines booked in ONE call, each item ONE book_bank_line under the key
  // <idempotencyKey>:<bankTxnId>, one leg named by its account number. As the Studio seat, so the items book
  // (an agent seat drafts each item). The replay must post ZERO further entries or lines.
  book_bank_lines: (fx) => {
    // One Bankkonto, one CSV statement carrying two lines on two days (an IBAN registers once).
    const bankAccountId = bankAccount(fx, 'bbls');
    fx.call('import_bank_statement', {
      bankAccountId,
      content: 'Datum;Text;Betrag\n02.03.2026;Papeterie Lindenhof;-25.00\n03.03.2026;Kontoführung März;-12.00\n',
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: 'bbls-csv',
    });
    const [a, b] = fx.deps.store.db
      .prepare('SELECT id AS bankTxnId FROM bank_txn WHERE workspace_id = ? AND bank_account_id = ? ORDER BY booking_date')
      .all(fx.workspaceId, bankAccountId);
    fx.deps.actor = 'studio';
    return {
      workspaceId: fx.workspaceId,
      items: [
        { bankTxnId: a.bankTxnId, target: { kind: 'accounts', legs: [{ accountId: '6500', amountMinor: 2500 }] } },
        { bankTxnId: b.bankTxnId, target: { kind: 'accounts', legs: [{ accountId: fx.accId('6800'), amountMinor: 1200 }] }, text: 'Kontoführung' },
      ],
      idempotencyKey: 'bbls-1',
    };
  },

  reopen_bank_line: (fx) => {
    const line = importedLine(fx, 'rbl', 2500, 'DBIT');
    fx.call('book_bank_line', {
      bankTxnId: line.bankTxnId,
      target: { kind: 'accounts', legs: [{ accountId: fx.accId('6500'), amountMinor: 2500 }] },
      idempotencyKey: 'rbl-book',
    });
    return { workspaceId: fx.workspaceId, bankTxnId: line.bankTxnId, reason: 'auf das falsche Konto gebucht', idempotencyKey: 'rbl-1' };
  },

  // D144 (A39 §12): the model rung's write over the REAL seams: the registered stub adapter with its
  // deterministic decide (measured calibration, de and fr declared), a chosen model, and an imported
  // line no reference and no history places. It records ONE model_decision row; its replay records
  // none (and a second key would find the same input `unchanged`). It posts nothing.
  suggest_bank_lines: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'sbl-sel' });
    const line = importedLine(fx, 'sbl', 8450, 'DBIT');
    return { workspaceId: fx.workspaceId, bankTxnIds: [line.bankTxnId], idempotencyKey: 'sbl-1' };
  },

  // D167 (A39 §13.1): the standard per counterparty, over a REAL camt line that names its counterparty
  // (an invented name and a published sample IBAN). `set_bank_standard` writes ONE row and its replay none;
  // `clear_bank_standard` stamps that row's supersession once and its replay nothing. Neither posts.
  // D175 (§14.1): the write is a Buchungsregel with a recipe (an asked leg with its code, the rest leg), a
  // Durchlaufkonto, a match text and a name, so the recipe path is what the double call drives.
  set_bank_standard: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const via = fx.call('create_account', { number: '1095', name: 'Durchlaufkonto Papeterie', type: 'asset', idempotencyKey: 'sbs-via' }).accountId;
    const line = importedPartyLine(fx, 'sbs', 3240, 'DBIT');
    return {
      workspaceId: fx.workspaceId,
      bankTxnId: line.bankTxnId,
      label: 'Papeterie Lindenhof',
      matchText: 'Rechnung',
      viaAccountId: via,
      legs: [
        { accountId: fx.accId('6500'), taxCode: 'VST-M', amount: { kind: 'ask', label: 'Material' } },
        // D177 (A39 §16.1): a computed leg, so the recipe's factor path is what the double call stores.
        { accountId: fx.accId('6900'), taxCode: null, amount: { kind: 'factor', label: 'Gebühr', num: 3, den: 100 } },
        { accountId: fx.accId('6800'), taxCode: null, amount: { kind: 'rest' }, description: 'Porto' },
      ],
      idempotencyKey: 'sbs-1',
    };
  },

  clear_bank_standard: (fx) => {
    const line = importedPartyLine(fx, 'cbs', 1880, 'DBIT');
    const set = fx.call('set_bank_standard', { bankTxnId: line.bankTxnId, accountId: fx.accId('6500'), taxCode: null, idempotencyKey: 'cbs-set' });
    return { workspaceId: fx.workspaceId, standardId: set.standard.id, idempotencyKey: 'cbs-1' };
  },

  // N03 (D183): the miner over a REAL pattern, not an empty book: three lines of one invented counterparty
  // (the published sample IBAN of importedPartyLine), each booked to 6500 through book_bank_line, so the
  // first call drafts ONE set_bank_standard Vorschlag (as system) and the replay finds its key and adds no
  // row. It posts nothing and writes no rule.
  mine_rules: (fx) => {
    const bankAccountId = bankAccount(fx, 'mnr');
    for (const n of [1, 2, 3]) {
      const line = importedPartyLine(fx, `mnr${n}`, 4100 + n, 'DBIT', bankAccountId);
      fx.call('book_bank_line', {
        bankTxnId: line.bankTxnId,
        target: { kind: 'accounts', legs: [{ accountId: fx.accId('6500'), amountMinor: 4100 + n }] },
        idempotencyKey: `mnr-book-${n}`,
      });
    }
    return { workspaceId: fx.workspaceId };
  },

  set_bank_sync_schedule: (fx) => {
    const bankAccountId = bankAccount(fx, 'sbss');
    const c = fx.call('bank_channel_connect', {
      host: { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER04', userId: 'USER0004' },
      routeBankAccountIds: [bankAccountId],
      confirm: true,
      idempotencyKey: 'sbss-conn',
    });
    // D142: the daily automatic fetch set to 07:30 (no ruleId, so it also clears an older build's rule
    // pointer): a valid write, idempotent on replay.
    return { workspaceId: fx.workspaceId, connectionId: c.connectionId, mode: 'daily', atTime: '07:30', idempotencyKey: 'sbss-1' };
  },

  // --- A07, the MWST-Abrechnung ----------------------------------------------------------------
  // The one WRITE this capability has, and it transmits nothing: there is no ESTV submission API,
  // so filing is a human uploading an eCH-0217 file to the ePortal and this verb recording that he
  // did. What it writes is A03's hard lock, once per month of the quarter, because `period_lock`
  // keys on YYYY-MM or YYYY and a quarter is neither.
  //
  // The gate's double call is what makes the idempotency claim testable HERE rather than only in
  // the A07 suite: A07 holds no key of its own, it derives one per month and hands it to A03, so
  // "a replay writes nothing" is a property of the delegation and not of a key this verb stores.
  vat_mark_filed: (fx) => ({
    workspaceId: fx.workspaceId,
    period: '2026-Q1',
    idempotencyKey: 'vmf-1',
  }),
  // r-due-extend (12.12.2026): records an ESTV extension of an UNFILED period's filing date, so the scenario
  // names Q2 (Q1 is the period `vat_mark_filed` seals above, in its own fixture). The write appends one
  // `vat_due_extension` row; the gate's double call under one key must append nothing more.
  vat_due_extend: (fx) => ({
    workspaceId: fx.workspaceId,
    period: '2026-Q2',
    extendedUntil: '2026-11-30',
    reason: 'Fristerstreckung ESTV, Verfügung vom 20.08.2026',
    idempotencyKey: 'vde-1',
  }),
  // US-A07.17: one `vat_box_entry` row per act. The setting is off by default, so each scenario switches it on first.
  vat_box_add: (fx) => {
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    einkaufSetting(fx, 'vat.entered_boxes', true, 'vba-on');
    return { workspaceId: fx.workspaceId, period: '2026-Q2', code: '900', amountMinor: 1500000, note: 'Kulturbeitrag der Gemeinde', idempotencyKey: 'vba-1' };
  },
  vat_box_remove: (fx) => {
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    einkaufSetting(fx, 'vat.entered_boxes', true, 'vbr-on');
    const { id } = fx.call('vat_box_add', { period: '2026-Q2', code: '415', amountMinor: 197600, note: 'Gemischte Verwendung, Schlüssel 12.50 %', idempotencyKey: 'vbr-add' });
    return { workspaceId: fx.workspaceId, id, idempotencyKey: 'vbr-1' };
  },

  // A07 §3.1b: an effektive sale of 2023 reversed in 2024, where the Saldosteuersatz governs by then.
  state_reversal_method: (fx) => {
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'srm-first' });
    const sale = fx.call('post_entry', {
      source: 'manual', date: '2023-12-20', idempotencyKey: 'srm-sale',
      lines: [
        { account: fx.accId('1100'), debit: 107700 },
        { account: fx.accId('3200'), credit: 100000, taxCode: 'UST81' },
        { account: fx.accId('2200'), credit: 7700 },
      ],
    });
    const undone = fx.call('reverse_entry', { entryId: sale.entryId, date: '2024-02-01', idempotencyKey: 'srm-undo' });
    fx.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2024-01-01' }, idempotencyKey: 'srm-vat' });
    return { workspaceId: fx.workspaceId, entryId: undone.reversalId, answer: 'reversal_day', idempotencyKey: 'srm-1' };
  },

  // --- A04, opening balances -------------------------------------------------------------------
  // Both A04 writes post through A02, so this is where §H-IDEMPOTENT actually bites, and the gate
  // asserts it on the whole-database SNAPSHOT rather than on a returned entry id: a verb that hands
  // back the right id while posting a second opening entry is exactly the defect worth catching.
  //
  // WHY THIS IS NOT THE VACUOUS SHAPE A PREVIOUS SCENARIO WAS REJECTED FOR: the assertion does not
  // count rows on a table whose PRIMARY KEY already forbids a second one. `journal_entry` has no
  // uniqueness constraint that would stop a duplicate opening entry, and no constraint at all keyed
  // on the opening position: the `journal_line` rows would simply be added and both entries would
  // sit there posted, doubling every balance. Nothing but the code prevents that, which is what
  // makes the double call load-bearing here.
  //
  // The self-balancing set below is deliberate too. It ties out on its own (15'900.00 a side), so no
  // clarification account is involved and the scenario cannot pass by way of a plugged difference.
  set_opening_balances: (fx) => ({
    workspaceId: fx.workspaceId,
    lines: [
      { account: fx.accId('1020'), debitMinor: 1250000 },
      { account: fx.accId('1100'), debitMinor: 340000 },
      { account: fx.accId('2000'), creditMinor: 190000 },
      { account: fx.accId('2800'), creditMinor: 1400000 },
    ],
    reference: 'Inventar per 01.01.2026',
    idempotencyKey: 'sob-1',
  }),

  // US-A04.9: a half-typed set, one side only. A double save must leave one draft at its first revision.
  save_opening_draft: (fx) => ({
    workspaceId: fx.workspaceId,
    asOf: '2026-07-01',
    lines: [{ account: fx.accId('1020'), debitMinor: 1250000 }, { account: '3000', creditMinor: 40000 }],
    reference: 'Saldenliste 30.06.2026',
    idempotencyKey: 'sod-1',
  }),
  delete_opening_draft: (fx) => {
    const { draftVersion } = fx.call('save_opening_draft', { lines: [{ account: '1020', debitMinor: 1250000 }], idempotencyKey: 'dod-seed' });
    return { workspaceId: fx.workspaceId, draftVersion, idempotencyKey: 'dod-1' };
  },

  // Accounts are named by NUMBER here rather than by id, which is the shape a migration file
  // actually carries: a CSV exported from another package knows chart numbers and knows nothing
  // about this workspace's internal ids. Resolving those numbers against the caller's own chart is
  // the §H-TENANT-sensitive step, so the scenario exercises it rather than routing around it.
  import_opening_balances: (fx) => ({
    workspaceId: fx.workspaceId,
    format: 'csv',
    mapping: { account: 'Konto', debit: 'Soll', credit: 'Haben' },
    rows: [
      { Konto: '1020', Soll: "12'500.00", Haben: '' },
      { Konto: '2800', Soll: '', Haben: "12'500.00" },
    ],
    idempotencyKey: 'iob-1',
  }),

  // --- A19, unarchive (finding F12) ------------------------------------------------------------
  // Appended at the END, because this list is append-only for the same merge reason the registry is.
  //
  // WHY THE DOUBLE CALL IS LOAD-BEARING HERE, and not the vacuous shape a previous scenario was
  // rejected for. The gate's assertion is a whole-database snapshot, not a COUNT on a table whose
  // PRIMARY KEY already forbids a second row. What the second call could write, and what nothing but
  // the code prevents, is a second `audit_log` row (plus its `audit_head` advance): the audit trail
  // is an append-only hash chain with no uniqueness constraint of any kind, so a verb that re-ran
  // instead of replaying its key would leave two `unarchive` events behind and the snapshot would
  // differ. `unarchive_bank_account` carries a key, so it is compared against the WHOLE database,
  // audit tables included.
  //
  // The account is archived FIRST, so the verb under test does real work on its first call. Skipping
  // that would leave both calls as no-ops on an already-active row and the scenario would pass for a
  // verb that did nothing at all.
  unarchive_bank_account: (fx) => {
    const bankAccountId = bankAccount(fx, 'uba');
    fx.call('archive_bank_account', { bankAccountId, idempotencyKey: 'uba-archive' });
    return { workspaceId: fx.workspaceId, bankAccountId, idempotencyKey: 'uba-1' };
  },

  // --- A24, access control ---------------------------------------------------------------------
  // Placed here with A24's own verbs and not at the bottom of the file, per the note under
  // READ_SCENARIOS: "appended at the end" is not a property an object literal keeps.
  //
  // EVERY ONE OF THESE RUNS AGAINST AN UNPROVISIONED WORKSPACE, which is the state every fixture
  // starts in and the state every workspace in existence is in today. `invite_member` is the verb
  // that ENDS it: it seats the calling actor as owner before it writes the invitee's pending row, so
  // that a workspace can never hold a pending invite and nobody in charge. That means the first
  // scenario below is also the one place in this gate where the ungated world becomes the gated one,
  // and it still has to be idempotent across the transition.
  invite_member: (fx) => ({
    workspaceId: fx.workspaceId,
    email: 'buchhalter@muster.ch',
    role: 'bookkeeper',
    displayName: 'B. Halter',
    idempotencyKey: 'im-1',
  }),

  // THE ACTOR CHANGES BETWEEN SETUP AND THE CALL UNDER TEST, deliberately, because that is the flow
  // rather than a trick to get the gate green. `invite_member` runs as the fixture's own actor and
  // performs the provisioning flip; `accept_invite` then binds a DIFFERENT session actor to the
  // invited identity.
  //
  // THE REDEEMING ACTOR IS NOT A D13 ONE, and D50 is why. The flip now seats BOTH `studio` and
  // `agent` as owners, so neither can redeem anything: they answer the new `actor_already_member`,
  // naming the row they already hold. The actor that CAN redeem is the named subject
  // `src/api/session.ts` describes for a tier with real identities, and the local-tier way to bound
  // `till mcp` to a narrow role is now `set_role` on the agent's own seat rather than an invite.
  accept_invite: (fx) => {
    const invited = fx.call('invite_member', {
      email: 'treuhand@muster.ch',
      role: 'treuhaender',
      idempotencyKey: 'ai-invite',
    });
    fx.deps.actor = 'treuhand:mueller';
    return { token: invited.token };
  },

  // The member under test is the PENDING invitee and never the owner: `last_owner` is a rail on the
  // only accepted owner, and a scenario that tripped it would be testing the refusal rather than the
  // verb. The second call sets the role it is already at, which returns early and writes nothing,
  // which is what makes this exempt from the key rule honestly rather than by assertion.
  set_role: (fx) => {
    const invited = fx.call('invite_member', {
      email: 'wechsler@muster.ch',
      role: 'bookkeeper',
      idempotencyKey: 'sr-invite',
    });
    return { workspaceId: fx.workspaceId, memberId: invited.memberId, role: 'viewer' };
  },

  // D264: the minter must be an accepted member, so the scenario provisions the workspace first (the
  // first invite seats the session as owner, `seatFirstOwner`). The double-call replays the memo, which
  // carries everything but the secret: no second row.
  mint_api_token: (fx) => {
    // Person only: the fixture's agent seat is refused person_only, so the scenario runs as the Studio seat.
    fx.deps.actor = 'studio';
    fx.call('invite_member', { email: 'mat@muster.ch', role: 'bookkeeper', idempotencyKey: 'mat-invite' });
    return { workspaceId: fx.workspaceId, label: 'Claude Desktop', expiresInDays: 30, idempotencyKey: 'mat-1' };
  },

  revoke_api_token: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('invite_member', { email: 'rat@muster.ch', role: 'bookkeeper', idempotencyKey: 'rat-invite' });
    const minted = fx.call('mint_api_token', { label: 'Skript', idempotencyKey: 'rat-mint' });
    return { workspaceId: fx.workspaceId, tokenId: minted.id };
  },

  revoke_member: (fx) => {
    const invited = fx.call('invite_member', {
      email: 'abgang@muster.ch',
      role: 'bookkeeper',
      idempotencyKey: 'rm-invite',
    });
    return { workspaceId: fx.workspaceId, memberId: invited.memberId };
  },

  // D278 V1 (Verwaltung): pausing and dating a membership. The member under test is a pending invitee, never an
  // owner, so `last_owner` is not what the scenario tests. Both are absolute: the replay finds the state set.
  set_member_suspended: (fx) => {
    const invited = fx.call('invite_member', { email: 'pause@muster.ch', role: 'bookkeeper', idempotencyKey: 'sms-invite' });
    return { workspaceId: fx.workspaceId, memberId: invited.memberId, suspended: true, reason: 'längere Abwesenheit' };
  },
  set_member_expiry: (fx) => {
    const invited = fx.call('invite_member', { email: 'revision@muster.ch', role: 'viewer', idempotencyKey: 'sme-invite' });
    return { workspaceId: fx.workspaceId, memberId: invited.memberId, expiresOn: '2999-03-31' };
  },
  // D281 V5: a custom role blocks one action; replaced whole, so the replay writes nothing.
  set_role_action_rights: (fx) => {
    const role = fx.call('define_role', { name: 'Einkauf ohne Senden', capabilities: ['manage_master_data'], idempotencyKey: 'sra-role' });
    return { workspaceId: fx.workspaceId, roleId: role.roleId, blocked: ['po_send'] };
  },

  // US-A24.29, .28, .88: one area by its word, a role by copy, two people in one act.
  set_role_area: (fx) => {
    const role = fx.call('define_role', { name: 'Kasse Laden', capabilities: ['cash.read'], idempotencyKey: 'sar-role' });
    return { workspaceId: fx.workspaceId, roleId: role.roleId, area: 'kasse', word: 'bearbeiten' };
  },
  copy_role: (fx) => ({ workspaceId: fx.workspaceId, template: 'revision', name: 'Revision Muster', idempotencyKey: 'cr-1' }),
  set_members: (fx) => {
    const a = fx.call('invite_member', { email: 'eins@muster.example', role: 'bookkeeper', idempotencyKey: 'smb-1' });
    const b = fx.call('invite_member', { email: 'zwei@muster.example', role: 'viewer', idempotencyKey: 'smb-2' });
    return { workspaceId: fx.workspaceId, changes: [{ memberId: a.memberId, role: 'treuhaender' }, { memberId: b.memberId, role: 'treuhaender', expiresOn: '2999-03-31' }] };
  },

  // `post` and nothing else, which is a real bundle rather than a placeholder: it is the narrowest
  // useful custom role and it exercises the registry validation on a name that IS in the registry.
  define_role: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Nur Buchen',
    capabilities: ['post'],
    idempotencyKey: 'dr-1',
  }),

  // The role is created and left UNHELD, because `role_in_use` refuses an archive while any member
  // still holds it. Assigning it first would make this scenario test that refusal instead.
  archive_role: (fx) => {
    const created = fx.call('define_role', {
      name: 'Vorübergehend',
      capabilities: ['post'],
      idempotencyKey: 'ar-define',
    });
    return { workspaceId: fx.workspaceId, roleId: created.roleId, idempotencyKey: 'ar-1' };
  },

  // --- G00, the customization framework --------------------------------------------------------
  // Every scenario runs on `contact`, one of the eight kinds in G00's OP3 registry. The kind is a
  // registry row rather than anything G00 special-cases, so exercising one exercises the mechanism.

  define_field: (fx) => ({
    workspaceId: fx.workspaceId,
    entityKind: 'contact',
    key: 'segment',
    labelI18n: { 'de-CH': 'Segment', en: 'Segment' },
    type: 'text',
    idempotencyKey: 'df-1',
  }),

  // A GENUINE DRAFT RELEASE, because `freshDeps` runs as actor `agent` (test/api/support.mjs) and that
  // is exactly the actor P8 stages. So this scenario exercises the real path rather than a no-op, and
  // the double call proves releasing an already-released field settles instead of erroring.
  confirm_field: (fx) => {
    const defined = fx.call('define_field', {
      entityKind: 'contact',
      key: 'confirm_me',
      labelI18n: { 'de-CH': 'Bestätigen', en: 'Confirm me' },
      type: 'text',
      idempotencyKey: 'cf-define',
    });
    return { workspaceId: fx.workspaceId, fieldDefId: defined.fieldDef.fieldDefId, idempotencyKey: 'cf-1' };
  },

  restore_field: (fx) => {
    const { fieldDefId } = fx.call('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Wieder da' }, type: 'text', idempotencyKey: 'rf-define' }).fieldDef;
    fx.call('archive_field', { fieldDefId, idempotencyKey: 'rf-archive' });
    return { workspaceId: fx.workspaceId, fieldDefId, idempotencyKey: 'rf-1' };
  },

  update_field: (fx) => {
    const { fieldDefId } = fx.call('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gruppe Muster' }, type: 'select', options: ['A'], idempotencyKey: 'uf-define' }).fieldDef;
    return { workspaceId: fx.workspaceId, fieldDefId, addOptions: ['B'], idempotencyKey: 'uf-1' };
  },

  archive_field: (fx) => {
    const defined = fx.call('define_field', {
      entityKind: 'contact',
      key: 'retired',
      labelI18n: { 'de-CH': 'Stillgelegt', en: 'Retired' },
      type: 'text',
      idempotencyKey: 'af-define',
    });
    return { workspaceId: fx.workspaceId, fieldDefId: defined.fieldDef.fieldDefId, idempotencyKey: 'af-1' };
  },

  // A REAL contact, not an invented id: `setFieldValue` proves the record exists in this tenant
  // before it hangs a value on it, so a fabricated id would exercise the refusal instead of the write.
  //
  // The field is CONFIRMED first and it has to be. The fixture actor is `agent`, so the def lands as a
  // P8 draft and a value on a draft is refused with `field_draft`: the first version of this scenario
  // skipped the confirm and the gate caught it, which is the draft mechanism working on its authors.
  set_field_value: (fx) => {
    const defined = fx.call('define_field', {
      entityKind: 'contact',
      key: 'lead_source',
      labelI18n: { 'de-CH': 'Herkunft', en: 'Lead source' },
      type: 'text',
      idempotencyKey: 'sfv-define',
    });
    fx.call('confirm_field', { fieldDefId: defined.fieldDef.fieldDefId, idempotencyKey: 'sfv-confirm' });
    const contact = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Muster AG',
      idempotencyKey: 'sfv-contact',
    });
    return {
      workspaceId: fx.workspaceId,
      entityKind: 'contact',
      entityId: contact.contact.id,
      fieldKey: 'lead_source',
      value: 'Empfehlung',
      idempotencyKey: 'sfv-1',
    };
  },

  // PERSONAL, not shared: the fixture actor holds every capability, so a shared view would pass the
  // gate without ever touching the `manage_saved_views` branch and prove nothing about it either way.
  create_saved_view: (fx) => ({
    workspaceId: fx.workspaceId,
    entityKind: 'contact',
    name: 'Meine Kunden',
    filters: { partyRole: 'customer' },
    columns: ['name'],
    layout: 'table',
    idempotencyKey: 'csv-1',
  }),

  update_saved_view: (fx) => {
    const created = fx.call('create_saved_view', {
      entityKind: 'contact',
      name: 'Zu ändern',
      idempotencyKey: 'usv-create',
    });
    return {
      workspaceId: fx.workspaceId,
      viewId: created.savedView.viewId,
      patch: { name: 'Geändert' },
      idempotencyKey: 'usv-1',
    };
  },

  // A true delete, so the second call would find nothing: the idempotency key is what makes the
  // replay return the original result instead of `not_found`, which is exactly what the gate checks.
  delete_saved_view: (fx) => {
    const created = fx.call('create_saved_view', {
      entityKind: 'contact',
      name: 'Zu löschen',
      idempotencyKey: 'dsv-create',
    });
    return { workspaceId: fx.workspaceId, viewId: created.savedView.viewId, idempotencyKey: 'dsv-1' };
  },

  // --- G05, document templates -------------------------------------------------------------------
  // Presentation only: none of the four writes can touch a money figure, and the byte-identity of
  // the QR payload under a template is proven in test/customization/document-templates.test.mjs;
  // what the gate proves here is the registry contract (idempotency-on-rows, tenant, parity).
  create_document_template: (fx) => ({
    workspaceId: fx.workspaceId,
    documentKind: 'invoice',
    name: 'Briefpapier Standard',
    footerI18n: { 'de-CH': 'Vielen Dank für Ihren Auftrag.\nZahlbar innert 30 Tagen.' },
    languageMode: 'fixed',
    fixedLocale: 'de-CH',
    idempotencyKey: 'cdt-1',
  }),

  update_document_template: (fx) => {
    const created = fx.call('create_document_template', {
      documentKind: 'quote',
      name: 'Offerte Vorlage',
      idempotencyKey: 'udt-create',
    });
    return {
      workspaceId: fx.workspaceId,
      templateId: created.template.templateId,
      patch: { name: 'Offerte Vorlage 2026', footerI18n: { 'de-CH': 'Gültig 30 Tage.' } },
      idempotencyKey: 'udt-1',
    };
  },

  set_default_document_template: (fx) => {
    const created = fx.call('create_document_template', {
      documentKind: 'invoice',
      name: 'Wird Standard',
      idempotencyKey: 'sddt-create',
    });
    return {
      workspaceId: fx.workspaceId,
      documentKind: 'invoice',
      templateId: created.template.templateId,
      idempotencyKey: 'sddt-1',
    };
  },

  archive_document_template: (fx) => {
    const created = fx.call('create_document_template', {
      documentKind: 'dunning_run',
      name: 'Alte Mahnvorlage',
      idempotencyKey: 'adt-create',
    });
    return { workspaceId: fx.workspaceId, templateId: created.template.templateId, idempotencyKey: 'adt-1' };
  },

  // --- G05 §10, dispatch texts -------------------------------------------------------------------
  // The one write of the send-log family. NATURALLY idempotent (no key, see IDEMPOTENCY_KEY_EXEMPT):
  // the double-call is the interesting half of this scenario, because a value-identical re-save must
  // leave the row BYTE-identical (updated_at included), which is how the naturally-idempotent claim
  // is tested rather than asserted. The subject and body deliberately use variables, so the save-time
  // validation path is exercised rather than skipped.
  dispatch_text_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    documentKind: 'invoice',
    locale: 'de-CH',
    subject: 'Rechnung {{invoice_number}} von {{company_name}}',
    body: 'Guten Tag {{contact_name}}\n\nIm Anhang die Rechnung {{invoice_number}} über {{amount_total}}, zahlbar bis {{due_date}}.\n\nFreundliche Grüsse\n{{company_name}}',
  }),
  // The inverse: a REAL saved slot is written first, so the first call deletes a row and the gate's
  // double-call then exercises the idempotent half (an unsaved slot answers ok, unchanged, and
  // touches nothing).
  dispatch_text_reset: (fx) => {
    fx.call('dispatch_text_upsert', {
      documentKind: 'quote',
      locale: 'fr-CH',
      subject: 'Offre {{quote_number}}',
      body: 'Bonjour {{contact_name}}',
    });
    return { workspaceId: fx.workspaceId, documentKind: 'quote', locale: 'fr-CH' };
  },

  // --- G06, notifications & inbox ----------------------------------------------------------------
  // The recipient is ALWAYS the fixture actor (`agent`): the queue verbs are self-scoped
  // structurally (an inbox is not a shared mailbox), so a scenario naming anyone else would be
  // refused with `forbidden` and prove nothing. `task.due` is a real registry event (E03's tick
  // moment), and the deliver scenario links a REAL contact through the OP3 pair so the
  // entity-existence check is exercised rather than skipped.

  notifications_deliver: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Melde AG', idempotencyKey: 'ntfd-seed' });
    return {
      workspaceId: fx.workspaceId,
      userId: 'agent',
      event: 'task.due',
      entityKind: 'contact',
      entityId: c.contact.id,
      summaryI18nKey: 'notifications.summary.task_due',
      summaryParams: { title: 'Offerte nachfassen' },
      idempotencyKey: 'ntfd-1',
    };
  },

  notifications_mark_read: (fx) => {
    const d = fx.call('notifications_deliver', {
      userId: 'agent',
      event: 'invoice.issued',
      summaryI18nKey: 'notifications.summary.invoice_issued',
      idempotencyKey: 'ntfr-seed',
    });
    return { workspaceId: fx.workspaceId, notificationId: d.notificationId, idempotencyKey: 'ntfr-1' };
  },

  notifications_mark_all_read: (fx) => {
    fx.call('notifications_deliver', {
      userId: 'agent',
      event: 'deal.stage_changed',
      summaryI18nKey: 'notifications.summary.deal_stage_changed',
      idempotencyKey: 'ntfa-seed',
    });
    return { workspaceId: fx.workspaceId, userId: 'agent', idempotencyKey: 'ntfa-1' };
  },

  notifications_archive: (fx) => {
    const d = fx.call('notifications_deliver', {
      userId: 'agent',
      event: 'payment.recorded',
      summaryI18nKey: 'notifications.summary.payment_recorded',
      idempotencyKey: 'ntfx-seed',
    });
    return { workspaceId: fx.workspaceId, notificationId: d.notificationId, idempotencyKey: 'ntfx-1' };
  },

  notifications_set_preference: (fx) => ({
    workspaceId: fx.workspaceId,
    userId: 'agent',
    event: 'deal.stage_changed',
    channel: 'email',
    enabled: true,
    digest: 'daily',
    idempotencyKey: 'ntfp-1',
  }),

  notifications_run_digest: (fx) => {
    // The real path: an email preference on a digest cadence, then a delivered item inside the
    // window, so the run gathers something and renders the local artifact (OP4, never transmitted).
    fx.call('notifications_set_preference', {
      userId: 'agent',
      channel: 'email',
      enabled: true,
      digest: 'daily',
      idempotencyKey: 'ntfg-pref',
    });
    fx.call('notifications_deliver', {
      userId: 'agent',
      event: 'task.due',
      summaryI18nKey: 'notifications.summary.task_due',
      idempotencyKey: 'ntfg-item',
    });
    return {
      workspaceId: fx.workspaceId,
      userId: 'agent',
      channel: 'email',
      periodStart: '2026-07-01',
      periodEnd: '2026-07-31',
      idempotencyKey: 'ntfg-1',
    };
  },

  // --- G02, plugin architecture & extension registry ---------------------------------------------
  // A zero-capability, zero-permission manifest whose pinned sha256 matches its payload and whose
  // compat_range admits the current core, so install lands clean (status installed) and the double
  // call replays through §H-IDEMPOTENT. The seed helper below is reused by the state verbs.
  install_plugin: (fx) => {
    const payload = 'conformance-plugin-payload';
    const sha256 = createHash('sha256').update(payload).digest('hex');
    return {
      workspaceId: fx.workspaceId,
      source: 'local',
      packageRef: {
        manifest: {
          name: 'Conformance Extension',
          version: '1.0.0',
          compat_range: '^1.0.0',
          sha256,
          capabilities: [],
          permissions: { requested: [] },
        },
        payload,
      },
      idempotencyKey: 'plg-install-1',
    };
  },
  enable_plugin: (fx) => ({ workspaceId: fx.workspaceId, pluginId: seedPlugin(fx, 'enable'), idempotencyKey: 'plg-enable-1' }),
  disable_plugin: (fx) => ({ workspaceId: fx.workspaceId, pluginId: seedPlugin(fx, 'disable'), idempotencyKey: 'plg-disable-1' }),
  uninstall_plugin: (fx) => ({ workspaceId: fx.workspaceId, pluginId: seedPlugin(fx, 'uninstall'), idempotencyKey: 'plg-uninstall-1' }),
  refresh_plugin_compat: (fx) => ({ workspaceId: fx.workspaceId, pluginId: seedPlugin(fx, 'refresh'), idempotencyKey: 'plg-refresh-1' }),

  // --- G01, automation rules ---------------------------------------------------------------------
  // EVERY SCENARIO USES A REAL TRIGGER AND A REAL ACTION, both read off the live registries rather
  // than invented. `contact.created` is emitted by `create_contact` and `create_contact` is a
  // registered write verb, so these rows exercise the real validation path instead of a shape that
  // happens to type-check. A rule naming an event or a tool that does not exist is REFUSED, and a
  // refused scenario fails the gate rather than passing it quietly.
  //
  // The trigger and the action are deliberately DIFFERENT verbs. Pointing `contact.created` at
  // `create_contact` is a self-triggering rule and the engine refuses it by name, which is the point
  // of that check but would make this scenario prove nothing.

  create_automation_rule: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Neuer Kunde: Notiz anlegen',
    trigger: { event: 'contact.created' },
    condition: { all: [{ field: 'result.contact.partyRole', op: 'eq', value: 'customer' }] },
    action: { tool: 'create_item', inputTemplate: { name: 'Onboarding {{result.contact.id}}', defaultUnitPriceMinor: 0 } },
    idempotencyKey: 'car-1',
  }),

  update_automation_rule: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Zu bearbeiten',
      trigger: { event: 'invoice.issued' },
      action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } },
      idempotencyKey: 'uar-create',
    });
    return {
      workspaceId: fx.workspaceId,
      ruleId: created.rule.ruleId,
      patch: { name: 'Bearbeitet', condition: null },
      idempotencyKey: 'uar-1',
    };
  },

  // ENABLE RUNS ON A GENUINELY DISABLED RULE, because `freshDeps` runs as actor `agent`
  // (test/api/support.mjs) and that is exactly the actor whose rules land disabled. So this exercises
  // the real P8 release path rather than a no-op, and the double call proves enabling an
  // already-enabled rule settles instead of erroring.
  enable_automation_rule: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Zu aktivieren',
      trigger: { event: 'invoice.issued' },
      action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } },
      idempotencyKey: 'ear-create',
    });
    return { workspaceId: fx.workspaceId, ruleId: created.rule.ruleId };
  },

  disable_automation_rule: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Zu deaktivieren',
      trigger: { event: 'invoice.issued' },
      action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } },
      idempotencyKey: 'dar-create',
    });
    return { workspaceId: fx.workspaceId, ruleId: created.rule.ruleId };
  },

  archive_automation_rule: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Zu archivieren',
      trigger: { event: 'invoice.issued' },
      action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } },
      idempotencyKey: 'aar-create',
    });
    return { workspaceId: fx.workspaceId, ruleId: created.rule.ruleId };
  },

  // A TICK WITH A REAL DUE RULE, not an empty one. An empty tick would settle trivially and prove
  // nothing about the property that matters: the second call is the same `asOf`, so it computes the
  // same occurrence key, and the UNIQUE index on `automation_run` is what makes the replay a no-op.
  // The rule is created by an explicit enable because the fixture actor is `agent`.
  run_due_automations: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Täglich ein Artikel',
      trigger: { event: 'schedule.daily' },
      action: { tool: 'create_item', inputTemplate: { name: 'Täglich', defaultUnitPriceMinor: 0 } },
      idempotencyKey: 'rda-create',
    });
    fx.call('enable_automation_rule', { ruleId: created.rule.ruleId });
    // THE `asOf` IS ON THE FIXTURE CLOCK'S OWN DAY, not thirteen days past it. It used to name
    // 2026-07-29 against a clock pinned to 2026-07-16, which is the future-`asOf` defect the wave
    // critic drove five ledger entries through, written into the contract as if it were the shape of
    // a legal call. `runDueAutomations` now refuses an `asOf` ahead of the injected clock. The
    // property this scenario exists to prove is untouched: both calls pass the SAME `asOf`, so both
    // compute the same occurrence key and the UNIQUE index makes the replay a no-op.
    return { workspaceId: fx.workspaceId, asOf: '2026-07-16T09:00:00.000Z' };
  },

  // A STUCK ROW HAS TO BE FORCED, and that is the point of the verb rather than a weakness of the
  // fixture. The engine is at-most-once: it claims `running` before invoking and settles exactly
  // once after, so the only thing that leaves a stuck row is a process dying in between, which no
  // sequence of verb calls can reproduce. The row is fired for real through the product first, then
  // its status is put back to `running` to stand in for that death. Nothing else is written by hand.
  retry_automation_run: (fx) => {
    const created = fx.call('create_automation_rule', {
      name: 'Nach dem Abschluss',
      trigger: { event: 'period.closed' },
      action: { tool: 'create_contact', inputTemplate: { partyRole: 'customer', name: 'Abschluss' } },
      idempotencyKey: 'rar-create',
    });
    fx.call('enable_automation_rule', { ruleId: created.rule.ruleId });
    fx.call('close_month', { period: '2026-03', idempotencyKey: 'rar-close' });
    const run = fx.deps.store.db
      .prepare('SELECT id FROM automation_run WHERE workspace_id = ? AND rule_id = ?')
      .get(fx.workspaceId, created.rule.ruleId);
    fx.deps.store.db
      .prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?")
      .run(run.id);
    return { workspaceId: fx.workspaceId, runId: run.id, idempotencyKey: 'rar-retry' };
  },

  // --- A17, vendor bills and expenses ------------------------------------------------------------
  // The creditor half of the money path, so the gate's double call is doing the same work it does for
  // A14: a bill recorded twice under one key must leave ONE bill, ONE journal entry and ONE set of
  // journal lines, and the comparison is against every row of every table (the audit trail included,
  // which is an append-only hash chain with no uniqueness constraint of any kind).
  //
  // Every scenario books a REAL Swiss purchase: gross CHF 1'081.00 at 8.1% Normalsatz, which
  // back-derives net 1'000.00 and Vorsteuer 81.00. That is the same canonical figure A14's scenarios
  // use from the sales side, on purpose: one arithmetic to check by eye across both halves of the
  // ledger.

  create_vendor_bill: (fx) => vendorBillInput(fx, 'cvb'),

  record_expense: (fx) => vendorBillInput(fx, 're'),

  post_vendor_bill: (fx) => {
    const bill = fx.call('create_vendor_bill', vendorBillInput(fx, 'pvb'));
    return { workspaceId: fx.workspaceId, vendorBillId: bill.vendorBillId, idempotencyKey: 'pvb-post' };
  },

  // Attaching the Beleg to a POSTED bill, which is the case that matters: it is the only column a
  // posted bill will let anything change, and the DB trigger refuses every other one. A draft would
  // have exercised the freely-editable path and proved nothing about the frozen row.
  attach_receipt: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'ar'));
    return {
      workspaceId: fx.workspaceId,
      vendorBillId: posted.vendorBillId,
      receiptRef: 'beleg/2026/kreditor-0042.pdf',
      idempotencyKey: 'ar-attach',
    };
  },

  // Voiding a POSTED bill, so the replay is compared across a REVERSING ENTRY rather than across a
  // status flip. A second call that re-ran instead of replaying its key would post a second reversal,
  // and 2000 Kreditoren would end up with a credit balance for a bill nobody owes.
  void_vendor_bill: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'vvb'));
    return {
      workspaceId: fx.workspaceId,
      vendorBillId: posted.vendorBillId,
      reason: 'Doppelt erfasst',
      date: '2026-03-05',
      idempotencyKey: 'vvb-void',
    };
  },

  // --- D237, area 07 Kreditoren und Zahlungen: the bill corrections ---------------------------------
  // The draft edit, the reference and the hold change no ledger row; the double call proves one row
  // stays one row. The migrated write-off, the reclass and the VAT correction each POST one entry, so a
  // re-run instead of a replay would book it twice: 2000 (write-off) or the expense and 1170 (the two
  // corrections) would move by double the amount.
  update_vendor_bill_draft: (fx) => {
    const input = vendorBillInput(fx, 'uvbd');
    const draft = fx.call('create_vendor_bill', input);
    // US-D00.14a: the line names its item only, so the expense account and the code come from the item.
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'uvbd-vat' });
    const item = fx.call('create_item', { name: 'Druckpapier', defaultUnitPriceMinor: 900, expenseAccountId: input.expenseAccountId, purchaseTaxCode: input.taxCode, idempotencyKey: 'uvbd-item' });
    const lines = [{ itemId: item.item.id, text: 'Druckpapier', amountMinor: input.amountMinor }];
    return { workspaceId: fx.workspaceId, vendorBillId: draft.vendorBillId, dueDate: '2026-04-15', lines, idempotencyKey: 'uvbd-1' };
  },

  update_vendor_bill_reference: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'uvbr'));
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, vendorReference: 'LG-uvbr-0043', idempotencyKey: 'uvbr-1' };
  },

  change_vendor_bill_due_date: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'cvbd'));
    fx.call('settings_set', { key: 'bills.due_change', value: 'reason', idempotencyKey: 'cvbd-set' });
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, dueDate: '2026-05-31', reason: '30 Tage mehr vereinbart', idempotencyKey: 'cvbd-1' };
  },

  // The booked bill is taken back and its copy opens: a re-run instead of a replay would find a void bill, or write a
  // second draft and a second storno.
  correct_vendor_bill: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'cvb2'));
    // `today`: the one month the call posts into. Under `booking_day` a locked booking month falls back to today (bill-fix.test.mjs).
    fx.call('settings_set', { key: 'bills.correct_booked', value: 'today', idempotencyKey: 'cvb2-set' });
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, reason: 'Betrag falsch erfasst', idempotencyKey: 'cvb2-1' };
  },

  drop_vendor_paper: (fx) => {
    const vendorId = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'dvp-vendor' }).contact.id;
    const asked = fx.call('set_vendor_paper', { vendorId, name: 'Versicherungsnachweis', idempotencyKey: 'dvp-ask' });
    return { workspaceId: fx.workspaceId, paperId: asked.paperId, idempotencyKey: 'dvp-1' };
  },

  set_vendor_paper: (fx) => {
    const vendorId = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'svp-vendor' }).contact.id;
    return { workspaceId: fx.workspaceId, vendorId, name: 'Versicherungsnachweis', receivedOn: '2026-01-10', validUntil: '2026-12-31', idempotencyKey: 'svp-1' };
  },

  set_vendor_bill_parts: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'svbp'));
    fx.call('settings_set', { key: 'bills.parts', value: 'on', idempotencyKey: 'svbp-set' });
    const first = 10000;
    const rest = posted.vendorBill.payableMinor - first;
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, parts: [{ dueDate: '2026-05-31', amountMinor: first }, { dueDate: '2026-07-31', amountMinor: rest }], idempotencyKey: 'svbp-1' };
  },

  set_vendor_bill_hold: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'svbh'));
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, hold: true, reason: 'Ware fehlt', idempotencyKey: 'svbh-1' };
  },

  write_off_migrated_vendor_bill: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Altlieferant AG', idempotencyKey: 'womv-vendor' });
    // A real minted id (the restore re-mints ids it recognises, so a hand-written one would stay behind).
    const id = fx.deps.ids.next('vbill');
    fx.deps.store.db
      .prepare(
        `INSERT INTO vendor_bill (id, workspace_id, contact_id, bill_date, due_date, currency, amount_is_gross, net_minor, tax_code,
           tax_amount_minor, gross_minor, payable_minor, expense_account_id, status, base_net_minor, base_tax_minor, base_gross_minor,
           base_payable_minor, created_at, posted_at, origin, vendor_reference)
         VALUES (?, ?, ?, '2025-12-15', '2026-01-14', 'CHF', 1, 50000, 'none', 0, 50000, 50000, ?, 'posted', 50000, 0, 50000, 50000,
           '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'migrated', 'ALT-77')`,
      )
      .run(id, fx.workspaceId, vendor.contact.id, fx.accId('6500'));
    return { workspaceId: fx.workspaceId, vendorBillId: id, offsetAccountId: fx.accId('2979'), reason: 'Irrtümlich übernommen', date: '2026-03-05', idempotencyKey: 'womv-1' };
  },

  // --- D237 (US-A17.20): the recurring supplier bill ---------------------------------------------------------
  // A series of rent from January drafts its due months on the first run; a re-run instead of a replay would find
  // each period already written (the UNIQUE period row), so it still writes nothing twice.
  create_bill_series: (fx) => {
    const vendor = billSeriesVendor(fx, 'cbs');
    return { workspaceId: fx.workspaceId, vendorId: vendor, title: 'Miete Büro', amountMinor: 250000, taxCode: 'none', expenseAccountId: fx.accId('6000'), cadence: 'monthly', startDate: '2026-01-01', idempotencyKey: 'cbs-1' };
  },

  pause_bill_series: (fx) => {
    const series = billSeriesReady(fx, 'pbs');
    return { workspaceId: fx.workspaceId, billSeriesId: series, pause: true, idempotencyKey: 'pbs-1' };
  },

  run_due_bill_series: (fx) => {
    billSeriesReady(fx, 'rdbs');
    return { workspaceId: fx.workspaceId, idempotencyKey: 'rdbs-1' };
  },

  resolve_bill_series_missed: (fx) => {
    const series = billSeriesReady(fx, 'rbsm');
    fx.deps.store.db.prepare("UPDATE bill_series SET status = 'active', paused_from = '2026-02-01', resumed_on = '2026-05-01' WHERE id = ?").run(series);
    return { workspaceId: fx.workspaceId, billSeriesId: series, decision: 'skip', idempotencyKey: 'rbsm-1' };
  },

  // A45: Einkauf's seam stores the order line a bill line belongs to; the double call leaves one link.
  link_bill_line: (fx) => {
    const s = purchasingSeed(fx, 'lbl');
    const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 2, unitPriceRappen: 10000 }], idempotencyKey: 'lbl-po' });
    const poLine = fx.call('po_get', { poId: po.poId }).lines[0].id;
    fx.call('vat_seed_defaults', {});
    const bill = fx.call('create_vendor_bill', { vendorId: s.vendorId, billDate: '2026-03-01', lines: [{ text: 'Ware', amountMinor: 21620, taxCode: 'none', accountId: fx.accId('4000') }], idempotencyKey: 'lbl-bill' });
    const lineId = fx.call('get_vendor_bill', { vendorBillId: bill.vendorBillId }).lines[0].id;
    return { workspaceId: fx.workspaceId, lineId, poLineId: poLine, idempotencyKey: 'lbl-1' };
  },

  // Two rows, two drafts; a re-run instead of a replay is still one set (the second run skips both by number).
  import_vendor_bills: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('create_contact', { partyRole: 'vendor', name: 'Import Lieferant AG', idempotencyKey: 'ivb-vendor' });
    const csv = 'supplier,invoice_number,bill_date,due_date,amount,tax_code,account\nImport Lieferant AG,IM-1,2026-03-01,2026-03-31,1081.00,VST-M,6500\nImport Lieferant AG,IM-2,2026-03-02,,540.50,VST-M,6500\n';
    return { workspaceId: fx.workspaceId, csv, idempotencyKey: 'ivb-1' };
  },

  // A second person approves (the Studio seat, the person-only precedent): one posting, the replay none.
  approve_vendor_bill: (fx) => {
    const draft = fx.call('create_vendor_bill', vendorBillInput(fx, 'apvb'));
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, vendorBillId: draft.vendorBillId, idempotencyKey: 'apvb-1' };
  },

  // D237 (kr-line-retention): a posted bill withholding 50.00 on 2980; the release is one entry and one new bill, and a
  // re-run instead of a replay is already_released.
  release_bill_retention: (fx) => {
    fx.call('create_account', { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc-2980' });
    personCall(fx, 'settings_set', { key: 'bills.retention_account', value: '2980', idempotencyKey: 'rbr-set' });
    const posted = fx.call('record_expense', { ...vendorBillInput(fx, 'rbr'), retentionMinor: 5000 });
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, date: '2026-03-10', dueDate: '2027-03-31', idempotencyKey: 'rbr-1' };
  },

  reject_vendor_bill: (fx) => {
    const draft = fx.call('create_vendor_bill', vendorBillInput(fx, 'rjvb'));
    return { workspaceId: fx.workspaceId, vendorBillId: draft.vendorBillId, reason: 'Betrag stimmt nicht mit der Bestellung', idempotencyKey: 'rjvb-1' };
  },

  reclassify_vendor_bill: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'rcvb'));
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, expenseAccountId: fx.accId('6570'), date: '2026-03-10', idempotencyKey: 'rcvb-1' };
  },

  correct_vendor_bill_vat: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'cvbv'));
    return { workspaceId: fx.workspaceId, vendorBillId: posted.vendorBillId, taxCode: 'VST-M26', date: '2026-03-10', reason: 'Reduzierter Satz', idempotencyKey: 'cvbv-1' };
  },

  // --- A47 (D237), the Anzahlung to a supplier ---------------------------------------------------------
  // Each write posts ONE entry, so a re-run instead of a replay would move 1190 twice. The shipped chart has no
  // 1190 (A39 D178 point 1), so each world adds it the way a book does.
  create_supplier_prepayment: (fx) => {
    prepaymentAccount(fx);
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Anzahlung Lieferant AG', idempotencyKey: 'csp-vendor' });
    return { workspaceId: fx.workspaceId, vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'csp-1' };
  },

  create_supplier_prepayment_invoice: (fx) => {
    prepaymentAccount(fx);
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Anzahlungsrechnung Lieferant AG', idempotencyKey: 'cspi-vendor' });
    return { workspaceId: fx.workspaceId, vendorId: vendor.contact.id, billDate: '2026-03-02', dueDate: '2026-04-01', vendorReference: 'AZ-1', amountMinor: 50000, taxCode: 'VST-M', idempotencyKey: 'cspi-1' };
  },

  apply_supplier_prepayment: (fx) => {
    prepaymentAccount(fx);
    const { billId, vendorId } = payableBillReady(fx, 'asp');
    const pre = fx.call('create_supplier_prepayment', { vendorId, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'asp-pre' });
    fx.call('settings_set', { key: 'bills.prepayment_fx_difference', value: 'cost', idempotencyKey: 'asp-set' });
    return { workspaceId: fx.workspaceId, supplierPrepaymentId: pre.supplierPrepaymentId, vendorBillId: billId, amountMinor: 50000, date: '2026-03-03', idempotencyKey: 'asp-1' };
  },

  // US-A47.5: the release posts ONE reversing entry and one row beside the set-off; a re-run instead of a replay is already_released.
  release_supplier_prepayment_application: (fx) => {
    prepaymentAccount(fx);
    const { billId, vendorId } = payableBillReady(fx, 'rspa');
    const pre = fx.call('create_supplier_prepayment', { vendorId, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'rspa-pre' });
    const applied = fx.call('apply_supplier_prepayment', { supplierPrepaymentId: pre.supplierPrepaymentId, vendorBillId: billId, amountMinor: 50000, date: '2026-03-03', idempotencyKey: 'rspa-apply' });
    return { workspaceId: fx.workspaceId, applicationId: applied.applicationId, date: '2026-03-09', idempotencyKey: 'rspa-1' };
  },

  refund_supplier_prepayment: (fx) => {
    prepaymentAccount(fx);
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Rückzahlung Lieferant AG', idempotencyKey: 'rsp-vendor' });
    const pre = fx.call('create_supplier_prepayment', { vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'rsp-pre' });
    return { workspaceId: fx.workspaceId, supplierPrepaymentId: pre.supplierPrepaymentId, amountMinor: 20000, bankAccountId: fx.accId('1020'), date: '2026-03-04', idempotencyKey: 'rsp-1' };
  },

  write_off_supplier_prepayment: (fx) => {
    prepaymentAccount(fx);
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Verlust Lieferant AG', idempotencyKey: 'wsp-vendor' });
    fx.call('settings_set', { key: 'bills.prepayment_loss_account', value: '6500', idempotencyKey: 'wsp-set' });
    const pre = fx.call('create_supplier_prepayment', { vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'wsp-pre' });
    return { workspaceId: fx.workspaceId, supplierPrepaymentId: pre.supplierPrepaymentId, amountMinor: 20000, date: '2026-03-04', reason: 'Konkurs', idempotencyKey: 'wsp-1' };
  },

  // A re-run instead of a replay is already_released.
  release_supplier_prepayment_use: (fx) => {
    prepaymentAccount(fx);
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Rücknahme Lieferant AG', idempotencyKey: 'lsp-vendor' });
    const pre = fx.call('create_supplier_prepayment', { vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'lsp-pre' });
    const lost = fx.call('write_off_supplier_prepayment', { supplierPrepaymentId: pre.supplierPrepaymentId, amountMinor: 20000, date: '2026-03-04', idempotencyKey: 'lsp-loss' });
    return { workspaceId: fx.workspaceId, useId: lost.writeOffId, date: '2026-03-05', reason: 'Doch bezahlt', idempotencyKey: 'lsp-1' };
  },

  void_supplier_prepayment: (fx) => {
    prepaymentAccount(fx);
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Storno Lieferant AG', idempotencyKey: 'vsp-vendor' });
    const pre = fx.call('create_supplier_prepayment', { vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: fx.accId('1020'), idempotencyKey: 'vsp-pre' });
    return { workspaceId: fx.workspaceId, supplierPrepaymentId: pre.supplierPrepaymentId, date: '2026-03-05', idempotencyKey: 'vsp-1' };
  },

  // --- A49 (D237), the supplier credit note ----------------------------------------------------------
  // The draft writes one row; post, refund and void each post ONE entry, so a re-run instead of a replay
  // would move 2000 twice; the set-off writes one application row per bill and no entry.
  create_vendor_credit: (fx) => {
    const posted = fx.call('record_expense', vendorBillInput(fx, 'cvc'));
    return { workspaceId: fx.workspaceId, correctsBillId: posted.vendorBillId, creditDate: '2026-03-05', amountMinor: 10810, vendorReference: 'GS-cvc-1', idempotencyKey: 'cvc-1' };
  },

  post_vendor_credit: (fx) => {
    const credit = creditDraft(fx, 'pvc');
    return { workspaceId: fx.workspaceId, vendorCreditId: credit.vendorCreditId, idempotencyKey: 'pvc-1' };
  },

  apply_vendor_credit: (fx) => {
    const credit = creditDraft(fx, 'avc');
    fx.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'avc-post' });
    return { workspaceId: fx.workspaceId, vendorCreditId: credit.vendorCreditId, applications: [{ vendorBillId: credit.billId, amountMinor: 10810 }], date: '2026-03-06', idempotencyKey: 'avc-1' };
  },

  // US-A49.5: the release writes one row beside the set-off and no entry; a re-run instead of a replay is already_released.
  release_vendor_credit_application: (fx) => {
    const credit = creditDraft(fx, 'rva');
    fx.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'rva-post' });
    const applied = fx.call('apply_vendor_credit', { vendorCreditId: credit.vendorCreditId, applications: [{ vendorBillId: credit.billId, amountMinor: 10810 }], date: '2026-03-06', idempotencyKey: 'rva-apply' });
    return { workspaceId: fx.workspaceId, applicationId: applied.vendorCredit.applications[0].id, date: '2026-03-09', reason: 'Falsche Rechnung', idempotencyKey: 'rva-1' };
  },

  refund_vendor_credit: (fx) => {
    const credit = creditDraft(fx, 'rvc');
    fx.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'rvc-post' });
    return { workspaceId: fx.workspaceId, vendorCreditId: credit.vendorCreditId, amountMinor: 10810, bankAccountId: fx.accId('1020'), date: '2026-03-07', idempotencyKey: 'rvc-1' };
  },

  void_vendor_credit: (fx) => {
    const credit = creditDraft(fx, 'vvc');
    fx.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'vvc-post' });
    return { workspaceId: fx.workspaceId, vendorCreditId: credit.vendorCreditId, date: '2026-03-08', reason: 'Doppelt erfasst', idempotencyKey: 'vvc-1' };
  },

  // --- A31, document capture ---------------------------------------------------------------------
  // The queue that feeds A17/E02 drafts. The gate's double call proves each write is idempotent on
  // ROWS: intake dedupes on content hash and replays its key (one capture, one file, one field set);
  // commit replays and never mints a second draft. Every scenario starts from a real SPC payload.

  capture_document: (fx) => ({
    workspaceId: fx.workspaceId,
    contentBase64: Buffer.from(SPC_FIXTURE, 'utf8').toString('base64'),
    mime: 'application/pdf',
    filename: 'beleg.pdf',
    idempotencyKey: 'cap-doc-1',
  }),

  // An operator correction: supersedes the QR-provenance vendor name with an operator/high value.
  // The double call replays under its key, so the field history stays identical.
  capture_extract: (fx) => {
    const captureId = seedCapture(fx, 'cap-ext');
    return {
      workspaceId: fx.workspaceId,
      captureId,
      source: 'operator',
      fields: [{ key: 'vendor_name', value: 'Lieferant GmbH (korrigiert)' }],
      idempotencyKey: 'cap-ext-1',
    };
  },

  // Commit into a DRAFT vendor bill. A re-run under the same key returns the original bill id and
  // creates no second draft (the money assertion this gate exists for).
  capture_commit: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: 'cap-cmt-vendor' });
    const captureId = seedCapture(fx, 'cap-cmt');
    return {
      workspaceId: fx.workspaceId,
      captureId,
      target: { taxCode: 'none', kind: 'vendor_bill', vendorId: vendor.contact.id, billDate: '2026-03-01', expenseAccountId: fx.accId('6500') },
      idempotencyKey: 'cap-cmt-1',
    };
  },

  capture_discard: (fx) => {
    const captureId = seedCapture(fx, 'cap-dsc');
    return { workspaceId: fx.workspaceId, captureId, reason: 'Kein Beleg', idempotencyKey: 'cap-dsc-1' };
  },

  // --- A34, payroll hand-off ---------------------------------------------------------------------
  // Two writes. The export produces a LOCAL artifact + one payroll_handoff_exports row; the double
  // call replays under its key (one export, one file). The wage posting is the ONE posting in this
  // lane: confirm:true posts ONE balanced entry through A02 (source=import), and the double call
  // returns the original posted entry and never posts a second one (the money assertion this gate
  // exists for). `list_payroll_handoffs` is a read: covered by the "no read mutates" rule, no
  // SCENARIOS/READ_SCENARIOS entry.
  payroll_handoff_export: (fx) => {
    seedEmployee(fx, 'phe');
    return { workspaceId: fx.workspaceId, format: 'json', idempotencyKey: 'phe-exp-1' };
  },

  wage_journal_post: (fx) => ({
    workspaceId: fx.workspaceId,
    lines: [
      { accountNumber: '5000', debitMinor: 500000, description: 'Bruttolohn' },
      { accountNumber: '5700', debitMinor: 50000, description: 'AG-Sozialbeitraege' },
      { accountNumber: '2260', creditMinor: 550000, description: 'Nettolohn' },
    ],
    entryDate: '2026-07-05',
    confirm: true,
    idempotencyKey: 'wjp-conf-1',
  }),

  // --- Q04, Lohnstammdaten (D242) ------------------------------------------------------------------
  // Two writes, neither posts. The profile write appends ONE payroll_profile version and the double call
  // replays its memo (one row). The absence detail needs payroll.absence_pay=on, set first, then ONE row.
  payroll_profile_set: (fx) => ({
    workspaceId: fx.workspaceId,
    employeeId: seedEmployee(fx, 'pps', false),
    profile: { residenceCanton: 'ZH', workCanton: 'ZH', workplace: 'Atelier' },
    idempotencyKey: 'pps-1',
  }),
  payroll_absence_detail_set: (fx) => {
    const employeeId = seedEmployee(fx, 'pad', false);
    const absenceId = fx.call('hr_absence_record', { employeeId, kind: 'accident', fromDate: '2026-07-01', toDate: '2026-07-03', idempotencyKey: 'pad-ab' }).absenceId;
    fx.call('settings_set', { key: 'payroll.absence_pay', value: 'on', idempotencyKey: 'pad-set' });
    return { workspaceId: fx.workspaceId, absenceId, continuedPayPct: 80, incapacityPct: 100, idempotencyKey: 'pad-1' };
  },

  // --- Q04, Lohn im eigenen Programm (D282, slice L2) ------------------------------------------------
  // Three shadow-realm writes (`realm: 'shadow'`): under payroll.mode=handoff they write the workspace's shadow file
  // and never the book, so the double call leaves the book's snapshot as it was by construction; the replay answer
  // comes from the shadow's own replays (`payroll_shadow_replays`) and must equal the first answer.
  payroll_wagetype_set: (fx) => ({ workspaceId: fx.workspaceId, number: '1000', name: 'Monatslohn Basis', idempotencyKey: 'pws-1' }),
  payroll_wagetype_retire: (fx) => ({ workspaceId: fx.workspaceId, number: '3700', reason: 'Wird nicht gebraucht', idempotencyKey: 'pwr-1' }),
  payroll_statutory_set: (fx) => ({ workspaceId: fx.workspaceId, key: 'in_kind.lunch_day', year: 2026, value: '10.00', note: 'Merkblatt 2.01, Stand 1.1.2026', idempotencyKey: 'pss-1' }),
  // Slice L3: person pay, insurers and the year opening, the same realm and the same replay table.
  payroll_person_pay_set: (fx) => {
    const { employeeId } = fx.call('hr_employee_upsert', { employee: { firstName: 'Mirta', lastName: 'Zellhofer', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: 'ppps-emp' });
    return { workspaceId: fx.workspaceId, employeeId, kind: 'basis', basis: 'monthly', amountMinor: 600000, validFrom: '2026-01-01', idempotencyKey: 'ppps-1' };
  },
  payroll_insurer_set: (fx) => ({ workspaceId: fx.workspaceId, record: 'contract', kind: 'uvg', name: 'Muster Versicherung', contractNumber: 'UVG-1', validFrom: '2026-01-01', idempotencyKey: 'pis-1' }),
  payroll_year_open: (fx) => ({ workspaceId: fx.workspaceId, year: 2027, confirm: true, idempotencyKey: 'pyo-1' }),
  // Slice L4: the run from draft to discard in the shadow realm; release and correction in a book switched over, where
  // the double call proves one released run and one correction draft on ROWS.
  payroll_run_create: (fx) => ({ workspaceId: fx.workspaceId, month: '2026-06', idempotencyKey: 'prc-1' }),
  payroll_run_calculate: (fx) => ({ workspaceId: fx.workspaceId, draftId: seedPayrollRun(fx, 'prk', 'create').draftId, idempotencyKey: 'prk-1' }),
  payroll_run_review: (fx) => ({ workspaceId: fx.workspaceId, draftId: seedPayrollRun(fx, 'prv', 'calculate').draftId, idempotencyKey: 'prv-1' }),
  payroll_run_release: (fx) => {
    liveBook(fx);
    return { workspaceId: fx.workspaceId, draftId: seedPayrollRun(fx, 'prr', 'review').draftId, idempotencyKey: 'prr-1' };
  },
  payroll_run_correct: (fx) => {
    liveBook(fx);
    const { employeeId, runId } = seedPayrollRun(fx, 'prx', 'release');
    fx.call('payroll_payout_profile_set', { employeeId, iban: 'CH8600762000000100001', idempotencyKey: 'prx-prof' });
    personCall(fx, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'prx-on' });
    fx.call('payroll_net_pay', { runMonth: '2026-06', bankAccountId: bankAccount(fx, 'prx'), lines: [{ employeeId, netMinor: 600000 }], controlTotalMinor: 600000, confirm: true, idempotencyKey: 'prx-pay' });
    personCall(fx, 'payroll_person_pay_set', { employeeId, kind: 'basis', basis: 'monthly', amountMinor: 620000, validFrom: '2026-06-01', idempotencyKey: 'prx-raise' });
    return { workspaceId: fx.workspaceId, runId, reason: 'Lohnerhöhung ab Juni', idempotencyKey: 'prx-1' };
  },
  payroll_run_post: (fx) => {
    liveBook(fx);
    return { workspaceId: fx.workspaceId, runId: seedPayrollRun(fx, 'prj', 'release').runId, confirm: true, idempotencyKey: 'prj-1' };
  },
  payroll_run_reverse: (fx) => {
    liveBook(fx);
    const { runId } = seedPayrollRun(fx, 'prb', 'release');
    personCall(fx, 'payroll_run_post', { runId, confirm: true, idempotencyKey: 'prb-post' });
    return { workspaceId: fx.workspaceId, runId, idempotencyKey: 'prb-1' };
  },
  payroll_run_pay: (fx) => {
    liveBook(fx);
    const { employeeId, runId } = seedPayrollRun(fx, 'prp', 'release');
    fx.call('payroll_payout_profile_set', { employeeId, iban: 'CH8600762000000100001', idempotencyKey: 'prp-prof' });
    personCall(fx, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'prp-on' });
    personCall(fx, 'payroll_run_post', { runId, confirm: true, idempotencyKey: 'prp-post' });
    return { workspaceId: fx.workspaceId, runId, bankAccountId: bankAccount(fx, 'prp'), confirm: true, idempotencyKey: 'prp-1' };
  },
  payroll_run_discard: (fx) => ({ workspaceId: fx.workspaceId, draftId: seedPayrollRun(fx, 'prd', 'calculate').draftId, reason: 'Falscher Monat', idempotencyKey: 'prd-1' }),
  payroll_ytd_import: (fx) => {
    const employeeId = seedEmployee(fx, 'pyi', false);
    const contentBase64 = Buffer.from(`employee_id;gross;ahv_base;deductions\n${employeeId};36'000.00;36'000.00;2'500.00\n`).toString('base64');
    return { workspaceId: fx.workspaceId, year: 2026, throughMonth: '2026-06', contentBase64, controlSums: { gross: 3600000 }, confirm: true, idempotencyKey: 'pyi-1' };
  },

  // L5 (paper 5, slice B): a released run fixes the year; the double call proves one more row.
  payroll_year_choices_set: (fx) => {
    liveBook(fx);
    seedPayrollRun(fx, 'pyc', 'release');
    return { workspaceId: fx.workspaceId, year: 2026, alvCeilingMethod: 'monthly', reason: 'Wie bei der alten Lohnbuchhaltung', idempotencyKey: 'pyc-1' };
  },

  // D171 (MONEY PATH: the owned A02 mirror): a synthetic wage journal is posted, and the double call
  // proves the reverse on ROWS: one mirror, the memo replayed, nothing written twice.
  wage_journal_reverse: (fx) => {
    const posted = fx.call('wage_journal_post', {
      lines: [
        { accountNumber: '5000', debitMinor: 500000, description: 'Bruttolohn' },
        { accountNumber: '5700', debitMinor: 50000, description: 'AG-Sozialbeitraege' },
        { accountNumber: '2260', creditMinor: 550000, description: 'Nettolohn' },
      ],
      entryDate: '2026-07-05',
      confirm: true,
      idempotencyKey: 'wjr-post',
    });
    return { workspaceId: fx.workspaceId, wageJournalPostId: posted.wageJournalPostId, reason: 'Falsche Lohnperiode', idempotencyKey: 'wjr-1' };
  },

  // Q01 (D242): the provider wage file, stored and linked to its gated record; the double call proves one
  // stored file and one record on ROWS.
  wage_file_upload: (fx) => ({
    workspaceId: fx.workspaceId,
    contentBase64: Buffer.from('account_number,debit_rappen,credit_rappen\n5000,100,0\n2260,0,100\n', 'utf8').toString('base64'),
    filename: 'lohn.csv',
    idempotencyKey: 'wfu-1',
  }),

  // Q01 (D242, MONEY PATH): an Ausgleichskasse bill against 2270 (seeded in a new book), confirmed; the double
  // call proves one entry and one payroll_settlements row.
  payroll_settlement_post: (fx) => ({
    workspaceId: fx.workspaceId,
    kind: 'insurer_bill',
    insurer: 'ak',
    entryDate: '2026-07-05',
    contributionsMinor: 120000,
    allowancesMinor: 43000,
    adminCostMinor: 2500,
    payableMinor: 79500,
    confirm: true,
    idempotencyKey: 'pst-conf-1',
  }),

  // Q03 (D242, MONEY PATH): a 13th-salary accrual, the setting turned on first; the double call proves one A38
  // pair and one payroll_accruals row.
  payroll_accrual_post: (fx) => {
    fx.call('settings_set', { key: 'payroll.accrue_13th', value: 'on', idempotencyKey: 'pac-set' });
    return { workspaceId: fx.workspaceId, kind: 'thirteenth', month: '2026-07', basisMinor: 600000, confirm: true, idempotencyKey: 'pac-conf-1' };
  },

  // --- Q05, payroll reports and import (D242) ----------------------------------------------------------
  // Four writes, none posts. A saved mapping is one row (the double call replays it); its archive moves one
  // flag once; a declared AHV wage is ONE append-only row per call (a replay must not add a second); the
  // bexio import creates the file's synthetic people once through E02's upsert (a replay creates nobody).
  payroll_mapping_save: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Lohnprogramm Beispiel',
    provider: 'Beispiel Lohn',
    columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben', description: 'Text' },
    idempotencyKey: 'pms-1',
  }),

  payroll_mapping_archive: (fx) => {
    const saved = fx.call('payroll_mapping_save', {
      name: 'Lohnprogramm Alt',
      columnMap: { account_number: 'Kto', debit_rappen: 'S', credit_rappen: 'H' },
      idempotencyKey: 'pma-save',
    });
    return { workspaceId: fx.workspaceId, mappingId: saved.mappingId, idempotencyKey: 'pma-1' };
  },

  payroll_ahv_declared_set: (fx) => ({
    workspaceId: fx.workspaceId,
    year: 2026,
    amountRappen: 6000000,
    note: 'Lohnbescheinigung Ausgleichskasse',
    idempotencyKey: 'pads-1',
  }),

  payroll_bexio_employees_import: (fx) => {
    fx.call('settings_set', { key: 'migration.bexio_payroll', value: 'on', idempotencyKey: 'pbx-on' });
    const csv = 'first_name;last_name;personal_number;email\nLena;Beispiel;17;lena@example.ch\nJon;Muster;18;jon@example.ch\n';
    const up = fx.call('files_upload', {
      contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
      mime: 'text/csv',
      filename: 'bexio-mitarbeitende.csv',
      title: 'bexio Mitarbeitende',
      idempotencyKey: 'pbx-up',
    });
    return { workspaceId: fx.workspaceId, fileRef: up.file.id, startsOn: '2026-01-01', employmentPct: 80, confirm: true, idempotencyKey: 'pbx-1' };
  },

  // --- Q02, Nettolöhne auszahlen (D242, MONEY PATH) ---------------------------------------------
  // Four writes. The payout profile is a versioned row (the double call replays: one version). The
  // net-pay run is the money assertion: confirm:true writes ONE run, its items, ONE pain.001 file and
  // ONE A02 entry (Debit 2260 / Credit 1020), and the double call replays the memo and writes nothing
  // twice. The advance posts Debit 1140 / Credit 1020 once. The slip store files one E00 file once.
  // SYNTHETIC: invented people and mod-97 IBANs on the published clearing number 00762.
  payroll_payout_profile_set: (fx) => ({
    workspaceId: fx.workspaceId,
    employeeId: seedEmployee(fx, 'ppps', false),
    iban: 'CH8600762000000100001',
    personnelRef: 'P-0001',
    garnishment: { payeeName: 'Betreibungsamt Musterstadt', iban: 'CH2400762000000900009', amountMinor: 50000, reference: 'Betreibung 26-1' },
    idempotencyKey: 'ppps-1',
  }),

  payroll_net_pay: (fx) => {
    const employeeId = seedEmployee(fx, 'pnp', false);
    fx.call('payroll_payout_profile_set', { employeeId, iban: 'CH8600762000000100001', idempotencyKey: 'pnp-prof' });
    // A money setting is human-only (the agent proposes it), so the fixture sets it as a person.
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'payroll.pay_net', value: 'on', idempotencyKey: 'pnp-on' });
    return {
      workspaceId: fx.workspaceId,
      runMonth: '2026-06',
      bankAccountId: bankAccount(fx, 'pnp'),
      lines: [{ employeeId, netMinor: 512345, iban: 'CH8600762000000100001' }],
      controlTotalMinor: 512345,
      confirm: true,
      idempotencyKey: 'pnp-1',
    };
  },

  payroll_advance_post: (fx) => {
    const employeeId = seedEmployee(fx, 'pap', false);
    fx.call('payroll_payout_profile_set', { employeeId, iban: 'CH8600762000000100001', idempotencyKey: 'pap-prof' });
    fx.call('create_account', { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'pap-1140' });
    // A money setting is human-only (the agent proposes it), so the fixture sets it as a person.
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'payroll.advances', value: 'on', idempotencyKey: 'pap-on' });
    return {
      workspaceId: fx.workspaceId,
      employeeId,
      amountMinor: 100000,
      date: '2026-06-10',
      bankAccountId: bankAccount(fx, 'pap'),
      confirm: true,
      idempotencyKey: 'pap-1',
    };
  },

  // Lohn US-Q02.9 (D282, slice L1c, MONEY PATH): a claim carried under payroll.negative_net = carry_forward in the
  // June run's own entry (Debit 1140 / Credit 2260 beside the wage), then written off: ONE entry Debit 5800 / Credit
  // 1140 «Lohnforderung abgeschrieben 06/2026» and ONE move; the double call replays the memo and writes nothing twice.
  // A person-only verb (an agent seat is refused person_only): the scenario runs as the Studio seat, the precedent of
  // the other person verbs. SYNTHETIC: invented people and a mod-97 IBAN on the published clearing number 00762.
  payroll_claim_settle: (fx) => {
    fx.deps.actor = 'studio';
    const paid = seedEmployee(fx, 'pcsq', false);
    const carried = seedEmployee(fx, 'pcsp', false);
    fx.call('payroll_payout_profile_set', { employeeId: paid, iban: 'CH8600762000000100001', idempotencyKey: 'pcs-prof' });
    fx.call('create_account', { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'pcs-1140' });
    fx.call('settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'pcs-on' });
    fx.call('settings_set', { key: 'payroll.negative_net', value: 'carry_forward', idempotencyKey: 'pcs-carry' });
    fx.call('payroll_net_pay', {
      runMonth: '2026-06',
      bankAccountId: bankAccount(fx, 'pcs'),
      lines: [{ employeeId: paid, netMinor: 400000 }, { employeeId: carried, netMinor: -8000 }],
      confirm: true,
      idempotencyKey: 'pcs-run',
    });
    const claimId = fx.call('list_payroll_net_claims', {}).claims[0].claimId;
    return { workspaceId: fx.workspaceId, claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt ohne Rückzahlung', date: '2026-07-15', expectOpenMinor: 8000, confirm: true, idempotencyKey: 'pcs-1' };
  },

  payroll_slip_file: (fx) => {
    const employeeId = seedEmployee(fx, 'psf', false);
    fx.call('settings_set', { key: 'payroll.store_slips', value: 'on', idempotencyKey: 'psf-on' });
    return {
      workspaceId: fx.workspaceId,
      employeeId,
      kind: 'lohnausweis',
      period: '2025',
      contentBase64: Buffer.from('%PDF-1.4 synthetic Lohnausweis').toString('base64'),
      idempotencyKey: 'psf-1',
    };
  },

  // --- A18, creditor payments (pain.001) ---------------------------------------------------------
  // A vendor's IBAN is written by its own verb (D65 leg f), a batch is drafted from one open A17
  // bill, generated, and paid; every double-call is a real money assertion on `mark_batch_paid`
  // (it posts through A14's recordPayment) and a row-shape one on the other three.

  set_creditor_bank_profile: (fx) => {
    const vendor = fx.call('create_contact', {
      workspaceId: fx.workspaceId,
      partyRole: 'vendor',
      name: 'Zahllauf Lieferant AG',
      idempotencyKey: 'scbp-vendor',
    });
    return {
      workspaceId: fx.workspaceId,
      vendorId: vendor.contact.id,
      iban: 'CH93 0076 2011 6238 5295 7',
      idempotencyKey: 'scbp-1',
    };
  },

  create_payment_batch: (fx) => {
    const { billId, vendorId } = payableBillReady(fx, 'cpb');
    const bankAccountId = bankAccount(fx, 'cpb');
    personCall(fx, 'set_creditor_bank_profile', {
      workspaceId: fx.workspaceId,
      vendorId,
      iban: 'CH93 0076 2011 6238 5295 7',
      idempotencyKey: 'cpb-cbp',
    });
    return {
      workspaceId: fx.workspaceId,
      bankAccountId,
      itemIds: [billId],
      executionDate: '2027-01-11',
      idempotencyKey: 'cpb-1',
    };
  },

  generate_pain001: (fx) => {
    const { batchId } = batchReady(fx, 'gp1');
    return { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'gp1-1' };
  },

  // The money assertion: `markBatchPaid` posts through A14's `recordPayment`, so a re-run instead of
  // a replay would double-book the outgoing payment and leave 2000 Kreditoren credited twice.
  mark_batch_paid: (fx) => {
    const { batchId } = batchReady(fx, 'mbp');
    fx.call('generate_pain001', { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'mbp-gen' });
    return {
      workspaceId: fx.workspaceId,
      batchId,
      confirmation: true,
      valueDate: '2026-03-20',
      idempotencyKey: 'mbp-1',
    };
  },

  // F4: abandon a draft batch. Discarding is idempotent (replayed under its key) and moves the batch
  // to the terminal `discarded` status without touching the ledger; a draft needs no confirmation.
  discard_payment_batch: (fx) => {
    const { batchId } = batchReady(fx, 'dpb');
    return { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'dpb-1' };
  },

  // --- D237: the supplier's IBAN, its payment options, and taking a bill out of a run -----------------
  // A person confirms a waiting IBAN (a governed seat is refused person_only, which the gate's own seat
  // is not); the double call leaves one history row. Removing an item discards the run and writes the
  // rest into a new one: a re-run instead of a replay would write a third run.
  confirm_creditor_iban: (fx) => {
    // A person-only verb: the scenario runs it as the Studio seat (the precedent of the other person verbs).
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'vendors.iban_change_confirm', value: 'confirm', idempotencyKey: 'cci-set' });
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Wechsel Lieferant AG', idempotencyKey: 'cci-vendor' });
    personCall(fx, 'set_creditor_bank_profile', { vendorId: vendor.contact.id, iban: 'CH93 0076 2011 6238 5295 7', idempotencyKey: 'cci-cbp1' });
    personCall(fx, 'set_creditor_bank_profile', { vendorId: vendor.contact.id, iban: 'CH56 0483 5012 3456 7800 9', idempotencyKey: 'cci-cbp2' });
    return { workspaceId: fx.workspaceId, vendorId: vendor.contact.id, confirm: true, iban: 'CH56 0483 5012 3456 7800 9', idempotencyKey: 'cci-1' };
  },

  set_creditor_payment_options: (fx) => {
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Lastschrift Lieferant AG', idempotencyKey: 'scpo-vendor' });
    personCall(fx, 'set_creditor_bank_profile', { vendorId: vendor.contact.id, iban: 'CH93 0076 2011 6238 5295 7', idempotencyKey: 'scpo-cbp' });
    return { workspaceId: fx.workspaceId, vendorId: vendor.contact.id, directDebit: true, idempotencyKey: 'scpo-1' };
  },

  // A rejected transfer of a generated run: the run is rewritten without it; a re-run instead of a replay would
  // rewrite it twice (and the second import is refused already_imported by the report's own MsgId).
  import_pain002: (fx) => {
    const { batchId } = batchReady(fx, 'ip2');
    fx.call('generate_pain001', { batchId, idempotencyKey: 'ip2-gen' });
    const row = fx.deps.store.db.prepare('SELECT msg_id FROM payment_batch WHERE id = ?').get(batchId);
    const item = fx.deps.store.db.prepare('SELECT end_to_end_id FROM payment_batch_item WHERE batch_id = ?').get(batchId);
    const xml = pain002Xml(row.msg_id, [[item.end_to_end_id, 'RJCT', 'AC04']]);
    return { workspaceId: fx.workspaceId, xml, idempotencyKey: 'ip2-1' };
  },

  // A person releases (the Studio seat, the person-only precedent); the double call leaves one release.
  release_payment_batch: (fx) => {
    const { batchId } = batchReady(fx, 'rlpb');
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'rlpb-1' };
  },

  // US-A18.24: person-only, and only on a run with its file that set a credit note off; a re-run instead of a replay is already_sent.
  mark_payment_advice_sent: (fx) => {
    const { batchId } = batchReady(fx, 'mpas', (billId) => {
      const credit = fx.call('create_vendor_credit', { correctsBillId: billId, creditDate: '2026-03-05', amountMinor: 5405, idempotencyKey: 'mpas-credit' });
      fx.call('post_vendor_credit', { vendorCreditId: credit.vendorCreditId, idempotencyKey: 'mpas-post' });
    });
    fx.call('generate_pain001', { batchId, idempotencyKey: 'mpas-file' });
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'mpas-1' };
  },

  remove_payment_batch_item: (fx) => {
    const { batchId, billId } = batchReady(fx, 'rpbi');
    return { workspaceId: fx.workspaceId, batchId, vendorBillId: billId, idempotencyKey: 'rpbi-1' };
  },

  // --- A40, payment timing ---------------------------------------------------------------------
  // None of the four posts: a Skonto term and a planned flow are sidecar rows, a proposal is one plan
  // row plus its lines (UNIQUE on the inputs hash, so a re-run on the same books adds no row under any
  // key), and drafting calls A18's createPaymentBatch once per date (a draft run, no journal row).
  liquidity_skonto_set: (fx) => {
    const { vendorId } = payableBillReady(fx, 'lss');
    return { workspaceId: fx.workspaceId, vendorId, rateBp: 200, days: 10, idempotencyKey: 'lss-1' };
  },

  liquidity_flow_set: (fx) => ({
    workspaceId: fx.workspaceId,
    label: 'Miete Büro',
    direction: 'out',
    amountMinor: 300000,
    currency: 'CHF',
    firstDate: '2026-08-01',
    recurrence: 'monthly',
    idempotencyKey: 'lfs-1',
  }),

  liquidity_plan_propose: (fx) => {
    liquidityWorld(fx, 'lpp');
    return { workspaceId: fx.workspaceId, floorMinor: 1000000, idempotencyKey: 'lpp-1' };
  },

  // The money assertion: a re-run instead of a replay would draft a SECOND A18 run for the same bill
  // (A18's already_batched would then refuse, so the replay is what keeps the call idempotent).
  liquidity_plan_draft_batches: (fx) => {
    const { bankAccountId } = liquidityWorld(fx, 'lpd');
    const plan = fx.call('liquidity_plan_propose', { floorMinor: 1000000, idempotencyKey: 'lpd-plan' });
    return { workspaceId: fx.workspaceId, planId: plan.planId, bankAccountId, idempotencyKey: 'lpd-1' };
  },

  // --- G00, workspace settings (D172) -----------------------------------------------------------
  // The registry's seed entry (the Pendenzen look-ahead for checklist steps, default 14 days). The set
  // writes one override row, one history row and one audit row; the reset removes an override the
  // setup really stored first, so its double-call proves a replay removes nothing twice.
  settings_set: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 10, reason: 'erster Versuch', idempotencyKey: 'sset-seed' });
    return { workspaceId: fx.workspaceId, key: 'checklists.attention_window_days', value: 21, reason: 'Monatsabschluss früher sehen', idempotencyKey: 'sset-1' };
  },
  settings_reset: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 30, reason: 'Vorbereitung', idempotencyKey: 'sres-seed' });
    return { workspaceId: fx.workspaceId, key: 'checklists.attention_window_days', reason: 'zurück zum Standard', idempotencyKey: 'sres-1' };
  },

  // --- G23, form layouts and the configuration package (D230) --------------------------------------
  // The item form: the set CHANGES a layout the setup really stored first (stock hidden), so its double call
  // proves a replay writes no second history row; the reset removes a really-stored layout. The apply carries a
  // setting and a form layout, previewed first (its digest is the preview's), so its double call proves the
  // replay writes no second apply-log row and no second history row.
  forms_set: (fx) => {
    fx.call('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'fms-seed' });
    return { workspaceId: fx.workspaceId, entityKind: 'item', layout: { hidden: ['category', 'stock'], required: ['sku'], prefill: { unit: 'hour' } }, idempotencyKey: 'fms-1' };
  },
  forms_reset: (fx) => {
    fx.call('forms_set', { entityKind: 'item', layout: { required: ['unit'] }, idempotencyKey: 'fmr-seed' });
    return { workspaceId: fx.workspaceId, entityKind: 'item', idempotencyKey: 'fmr-1' };
  },
  config_apply: (fx) => {
    // Person only (D230 principle 1): the fixture's agent seat is refused, so the scenario runs as the Studio seat.
    fx.deps.actor = 'studio';
    const pkg = {
      format: 'till.config',
      formatVersion: 1,
      layers: { settings: { 'checklists.attention_window_days': 21 }, forms: { item: { order: [], hidden: ['stock'], required: [], prefill: { kind: 'service' } } }, fields: {}, plugins: [] },
    };
    const preview = fx.call('config_diff', { package: pkg });
    return { workspaceId: fx.workspaceId, package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'cfa-1' };
  },
  // G24 K1 (US-G24.4): the way back over a really-applied package (a setting and a form layout in ONE change set),
  // as a person (the money-path rows an agent may not restore directly would only be named). Its double call proves
  // the replay writes no second ledger row, history row or layout row.
  config_revert: (fx) => {
    fx.deps.actor = 'studio';
    const pkg = {
      format: 'till.config',
      formatVersion: 1,
      layers: { settings: { 'checklists.attention_window_days': 21 }, forms: { item: { order: [], hidden: ['stock'], required: [], prefill: {} } }, fields: {}, plugins: [] },
    };
    const preview = fx.call('config_diff', { package: pkg });
    const applied = fx.call('config_apply', { package: pkg, expectPreviewSha256: preview.previewSha256, idempotencyKey: 'cfr-seed' });
    return { workspaceId: fx.workspaceId, changeSet: applied.changeSet, reason: 'Versuch zurücknehmen', idempotencyKey: 'cfr-1' };
  },

  // --- P00, the shop module (D229) ---------------------------------------------------------------
  // The module is on and a person's seat calls (connect and push are human-only); the synthetic Shopify double
  // stands behind the real host port. Connect without a token mints the one-time paste link; disconnect, the
  // item data, the collections and a real push run against a connected store, so each double call proves the
  // replay writes no second row and sends nothing twice.
  shop_connect_shopify: (fx) => {
    shopWorld(fx, 'shc');
    return { workspaceId: fx.workspaceId, storeDomain: SHOP_STORE, idempotencyKey: 'shc-1' };
  },
  shop_disconnect: (fx) => {
    const { channelId } = shopWorld(fx, 'shd', { connected: true });
    return { workspaceId: fx.workspaceId, channelId, idempotencyKey: 'shd-1' };
  },
  shop_item_set: (fx) => {
    const { itemId } = shopWorld(fx, 'shi');
    return { workspaceId: fx.workspaceId, itemId, patch: { handle: 'tasse', texts: { de: { seoTitle: 'Tasse', body: '<p>Steingut</p>' } } }, idempotencyKey: 'shi-1' };
  },
  shop_collection_upsert: (fx) => {
    shopWorld(fx, 'shu');
    const view = fx.call('create_saved_view', { entityKind: 'item', name: 'Tassen', filters: { query: 'Tasse' }, idempotencyKey: 'shu-v' });
    const savedViewId = view.savedView.viewId;
    return { workspaceId: fx.workspaceId, collection: { title: { de: 'Tassen' }, handle: 'tassen', savedViewId }, idempotencyKey: 'shu-1' };
  },
  shop_collection_delete: (fx) => {
    shopWorld(fx, 'shx');
    const view = fx.call('create_saved_view', { entityKind: 'item', name: 'Tassen', filters: { query: 'Tasse' }, idempotencyKey: 'shx-v' });
    const savedViewId = view.savedView.viewId;
    const c = fx.call('shop_collection_upsert', { collection: { title: { de: 'Tassen' }, handle: 'tassen', savedViewId }, idempotencyKey: 'shx-c' });
    return { workspaceId: fx.workspaceId, collectionId: c.collection.id, idempotencyKey: 'shx-1' };
  },
  shop_push: (fx) => {
    const { itemId, channelId } = shopWorld(fx, 'shp', { connected: true });
    fx.call('shop_item_set', { itemId, patch: { listedOn: ['gid://shopify/Publication/1'] }, idempotencyKey: 'shp-s' });
    const preview = fx.call('shop_push_preview', { channelId });
    return { workspaceId: fx.workspaceId, channelId, expectPreviewSha256: preview.previewSha256, reason: 'Erster Katalog', idempotencyKey: 'shp-1' };
  },

  // --- G00, per-person preferences (D178 point 7) ----------------------------------------------
  // The appearance area, person scope, keyed by the calling seat. The set changes a value the setup
  // really stored first, so its double call proves a second identical set writes nothing (both writes
  // are key-exempt absolute setters); the reset clears a whole area holding a stored value, so its
  // double call proves a replay removes nothing twice.
  prefs_set: (fx) => {
    fx.call('prefs_set', { key: 'appearance.theme', value: 'light', forPerson: 'studio' });
    // D213 (R5): the agent seat arranges the person it names, never a row of its own.
    return { workspaceId: fx.workspaceId, key: 'appearance.theme', value: 'dark', forPerson: 'studio' };
  },
  prefs_reset: (fx) => {
    fx.call('prefs_set', { key: 'appearance.density', value: 'kompakt', forPerson: 'studio' });
    return { workspaceId: fx.workspaceId, area: 'appearance', forPerson: 'studio' };
  },

  // --- D303 Insights: the person's board in insights.board, written through the preference registry ----------
  // Every write is an absolute setter on the person the agent seat names (forPerson, the prefs_set rule). The add
  // has no id, so the chart's id is its spec's hash and the double call finds it there; the change, the
  // arrangement, the clear and the look re-assert the same state; the reset and the remove find nothing left.
  insights_chart_add: (fx) => ({ workspaceId: fx.workspaceId, chart: { measure: 'revenue', groupBy: 'quarter', title: 'Umsatz pro Quartal' }, forPerson: 'studio' }),
  insights_chart_update: (fx) => ({ workspaceId: fx.workspaceId, chartId: 'umsatz', changes: { groupBy: 'quarter', type: 'line' }, forPerson: 'studio' }),
  insights_chart_remove: (fx) => ({ workspaceId: fx.workspaceId, chartId: 'bilanz' }),
  insights_board_arrange: (fx) => ({ workspaceId: fx.workspaceId, sizes: [{ chartId: 'ekq', w: 6, h: 2 }], forPerson: 'studio' }),
  insights_board_reset: (fx) => {
    // The agent drafts a chart for the person; the person, in the Studio seat, goes back to the starter board.
    fx.call('insights_chart_add', { chart: { measure: 'liquidity' }, forPerson: 'studio' });
    return { workspaceId: fx.workspaceId };
  },
  insights_marks_clear: (fx) => {
    // The agent adds for the person (marked new); the person, in the Studio seat, has seen it.
    fx.call('insights_chart_add', { chart: { measure: 'liquidity' }, forPerson: 'studio' });
    return { workspaceId: fx.workspaceId };
  },
  insights_refresh_mark: (fx) => ({ workspaceId: fx.workspaceId, forPerson: 'studio' }),

  // --- turnover-2: the person's board on the Umsatz page (turnover.board), the same shape --------------------
  turnover_chart_add: (fx) => ({ workspaceId: fx.workspaceId, chart: { measure: 'turnover', groupBy: 'quarter', title: 'Umsatz pro Quartal' }, forPerson: 'studio' }),
  turnover_chart_update: (fx) => ({ workspaceId: fx.workspaceId, chartId: 'umsatz', changes: { groupBy: 'account', type: 'donut', compare: 'none' }, forPerson: 'studio' }),
  turnover_chart_remove: (fx) => ({ workspaceId: fx.workspaceId, chartId: 'quellen' }),
  turnover_board_arrange: (fx) => ({ workspaceId: fx.workspaceId, sizes: [{ chartId: 'kunden', w: 6, h: 2 }], forPerson: 'studio' }),
  turnover_board_reset: (fx) => {
    fx.call('turnover_chart_add', { chart: { measure: 'average' }, forPerson: 'studio' });
    return { workspaceId: fx.workspaceId };
  },
  turnover_board_restore: (fx) => ({ workspaceId: fx.workspaceId, charts: [{ id: 'umsatz', measure: 'turnover', groupBy: 'month' }] }),
  turnover_start_set: (fx) => {
    fx.call('turnover_chart_update', { chartId: 'umsatz', changes: { groupBy: 'account', type: 'donut', compare: 'none' } });
    return { workspaceId: fx.workspaceId, from: 'mine' };
  },
  turnover_marks_clear: (fx) => {
    fx.call('turnover_chart_add', { chart: { measure: 'average' }, forPerson: 'studio' });
    return { workspaceId: fx.workspaceId };
  },

  // --- N00, the Hausbuch (D183) -------------------------------------------------------------------
  // A counterparty note given as a raw name (folded into the bank's `name:` key) and an account note by
  // number. The set CHANGES a note the setup really wrote, so its double call proves a replay rewrites
  // nothing and writes no second history row; the archive retires a really-stored note, so its double
  // call proves a replay archives nothing twice.
  hausbuch_note_set: (fx) => {
    const seeded = fx.call('hausbuch_note_set', { text: 'Bürobedarf immer auf 6500 buchen.', scope: { kind: 'counterparty', ref: 'Papeterie Lindengrund AG' }, idempotencyKey: 'hbs-seed' });
    return { workspaceId: fx.workspaceId, id: seeded.note.id, text: 'Bürobedarf auf 6500, Vorsteuer mit VST81.', scope: { kind: 'account', ref: '6500' }, idempotencyKey: 'hbs-1' };
  },
  hausbuch_note_archive: (fx) => {
    const seeded = fx.call('hausbuch_note_set', { text: 'Bezugsteuer wird nicht deklariert.', scope: { kind: 'topic', ref: 'MWST' }, idempotencyKey: 'hba-seed' });
    return { workspaceId: fx.workspaceId, id: seeded.note.id, idempotencyKey: 'hba-1' };
  },

  // --- R01, the Kassenbuch (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // A cash Einnahme on the implicit Kasse (stored by this first write) against 3200, without VAT, with its party:
  // the double call proves a replay books no second entry and no second sidecar row.
  book_cash_entry: (fx) => ({
    workspaceId: fx.workspaceId,
    direction: 'in',
    amountMinor: 4500,
    date: '2026-03-02',
    counterAccountId: fx.accId('3200'),
    party: 'Laufkundschaft',
    text: 'Barverkauf Postkarten',
    idempotencyKey: 'cbe-1',
  }),
  // A seeded Grund changed in place (a stored reason after the first write), and one archived.
  set_cash_reason: (fx) => ({ workspaceId: fx.workspaceId, code: 'porto', name: 'Porto und Versand', direction: 'out', counterAccountNumber: '6500', idempotencyKey: 'csr-1' }),
  archive_cash_reason: (fx) => ({ workspaceId: fx.workspaceId, code: 'porto', idempotencyKey: 'car-1' }),
  // A one-row CSV cash book (a cash withdrawal from the bank, Grund by name): each row one entry under its own key.
  import_cash_book: (fx) => ({ workspaceId: fx.workspaceId, content: 'RGF0dW07VGV4dDtFaW5uYWhtZTtBdXNnYWJlO0dydW5kO1BhcnRlaQowMi4wMy4yMDI2O0JhcmdlbGQgYWIgQmFuazsyMDAuMDA7O0JhcmdlbGRiZXp1ZyBCYW5rO0JlaXNwaWVsYmFuayBBRwo=', filename: 'kassenbuch.csv', idempotencyKey: 'icb-1' }),
  // (R01 end)

  // --- R02, Kassensturz und Tagesabschluss (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // A person's acts (cash.agent_counts = human_only), so the Studio seat. The Kasse is funded with an invented
  // 500.00 and counted 7.50 short, so the count posts its difference entry: the double call proves a replay
  // writes no second count and no second entry. The close takes its count inline and posts a 2.00 shortfall; the
  // reopen undoes a really closed day; the confirmation comes from a second person.
  record_cash_count: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('post_entry', { date: '2026-07-15', source: 'manual', lines: [{ account: fx.accId('1000'), debit: 50_000 }, { account: fx.accId('1020'), credit: 50_000 }], idempotencyKey: 'rcc-fund' });
    return { workspaceId: fx.workspaceId, day: '2026-07-15', denominations: { 20000: 2, 5000: 1, 2000: 2, 50: 5 }, idempotencyKey: 'rcc-1' };
  },
  confirm_cash_count: (fx) => {
    fx.deps.actor = 'studio';
    const c = fx.call('record_cash_count', { day: '2026-07-15', countedMinor: 0, idempotencyKey: 'ccc-count' });
    fx.deps.actor = 'owner';
    return { workspaceId: fx.workspaceId, countId: c.count.id, idempotencyKey: 'ccc-1' };
  },
  reverse_cash_count: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('post_entry', { date: '2026-07-15', source: 'manual', lines: [{ account: fx.accId('1000'), debit: 10_000 }, { account: fx.accId('1020'), credit: 10_000 }], idempotencyKey: 'rvc-fund' });
    const c = fx.call('record_cash_count', { day: '2026-07-15', countedMinor: 9_500, idempotencyKey: 'rvc-count' });
    return { workspaceId: fx.workspaceId, countId: c.count.id, reason: 'Falsch gezählt (erfunden)', idempotencyKey: 'rvc-1' };
  },
  close_cash_day: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('post_entry', { date: '2026-07-15', source: 'manual', lines: [{ account: fx.accId('1000'), debit: 10_000 }, { account: fx.accId('1020'), credit: 10_000 }], idempotencyKey: 'ccd-fund' });
    return { workspaceId: fx.workspaceId, day: '2026-07-15', countedMinor: 9_800, idempotencyKey: 'ccd-1' };
  },
  reopen_cash_day: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('close_cash_day', { day: '2026-07-15', countedMinor: 0, idempotencyKey: 'rcd-close' });
    return { workspaceId: fx.workspaceId, day: '2026-07-15', reason: 'Ein Beleg fehlte (erfunden)', idempotencyKey: 'rcd-1' };
  },
  // (R02 end)

  // --- R03, the Tagesumsatz (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // One day of an invented bakery: 8.1 % and 2.6 % gross, paid in cash, by card and by TWINT. The double call proves
  // the memo replays the one entry and writes no second takings row; the reversal rule reverses its entry.
  post_cash_takings: (fx) => ({
    workspaceId: fx.workspaceId,
    day: '2026-03-02',
    lines: [
      { rate: 8.1, grossMinor: 10810 },
      { rate: 2.6, grossMinor: 5130 },
    ],
    tenders: [
      { tender: 'cash', amountMinor: 8940 },
      { tender: 'card', amountMinor: 5000 },
      { tender: 'twint', amountMinor: 2000 },
    ],
    text: 'Tagesumsatz Bäckerei Musterlinde',
    idempotencyKey: 'takings-1',
  }),
  // (R03 end)

  // --- R04, the counter sale, receipts and returns (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // A Kasse switched on by a person (pos.enabled is human-only), VAT seeded, and a real two-rate sale with change,
  // so every scenario drives the posting path: one balanced entry, a frozen receipt, a gapless number.
  pos_sale_post: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    return {
      workspaceId: fx.workspaceId,
      lines: [
        { description: 'Schneidebrett Eiche', quantity: 2, unitPriceMinor: 4500 },
        { description: 'Bienenhonig 500 g', unitPriceMinor: 1290, taxCode: 'UST26' },
      ],
      tenders: [{ tender: 'card', amountMinor: 5000 }, { tender: 'cash', amountMinor: 6000 }],
      idempotencyKey: 'pos-sale-1',
    };
  },
  pos_refund_post: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    const sold = fx.call('pos_sale_post', { lines: [{ description: 'Schneidebrett Eiche', quantity: 2, unitPriceMinor: 4500 }], tenders: [{ tender: 'cash', amountMinor: 9000 }], idempotencyKey: 'pos-rf-seed' });
    return { workspaceId: fx.workspaceId, saleId: sold.sale.saleId, lines: [{ saleLineId: sold.sale.lines[0].lineId, quantity: 1 }], idempotencyKey: 'pos-rf-1' };
  },
  pos_sale_void: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    const sold = fx.call('pos_sale_post', { lines: [{ description: 'Holzlöffel-Set', unitPriceMinor: 3600 }], tenders: [{ tender: 'cash', amountMinor: 4000 }], idempotencyKey: 'pos-v-seed' });
    return { workspaceId: fx.workspaceId, saleId: sold.sale.saleId, reason: 'falsch getippt', idempotencyKey: 'pos-v-1' };
  },
  pos_receipt_reprint: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    const sold = fx.call('pos_sale_post', { lines: [{ description: 'Holzkelle', unitPriceMinor: 1800 }], tenders: [{ tender: 'cash', amountMinor: 2000 }], idempotencyKey: 'pos-rp-seed' });
    return { workspaceId: fx.workspaceId, saleId: sold.sale.saleId, idempotencyKey: 'pos-rp-1' };
  },
  // The seam without a relay answers needs_email_transport and records the attempt; the relay double sends.
  pos_receipt_email: (fx) => {
    fx.deps.actor = 'studio';
    fx.deps.emailRelay = { send: () => ({ ok: true }) };
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    fx.call('settings_set', { key: 'pos.receipt_email', value: 'on', idempotencyKey: 'pos-mail-on' });
    const sold = fx.call('pos_sale_post', { lines: [{ description: 'Holzkelle', unitPriceMinor: 1800 }], tenders: [{ tender: 'cash', amountMinor: 1800 }], idempotencyKey: 'pos-em-seed' });
    return { workspaceId: fx.workspaceId, saleId: sold.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey: 'pos-em-1' };
  },
  pos_fiscal_sign: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'pos.enabled', value: 'on', idempotencyKey: 'pos-on' });
    const sold = fx.call('pos_sale_post', { lines: [{ description: 'Holzkelle', unitPriceMinor: 1800 }], tenders: [{ tender: 'cash', amountMinor: 1800 }], idempotencyKey: 'pos-fs-seed' });
    return { workspaceId: fx.workspaceId, saleId: sold.sale.saleId, fiscalReceiptId: 'SIG-0001', signature: 'c2lnbmF0dXI=', idempotencyKey: 'pos-fs-1' };
  },
  // A cash payment of an issued invoice: the Quittung is frozen once (the counter sale need not be on).
  pos_payment_receipt: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Anna Beispiel', idempotencyKey: 'pos-pr-c' });
    const doc = fx.call('create_document', { type: 'invoice', contactId: c.contact.id, lines: [{ description: 'Drechselkurs', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'pos-pr-doc' });
    fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'pos-pr-issue' });
    const pay = fx.call('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 10810, bankAccountId: fx.accId('1000'), allocations: [{ documentId: doc.document.id, amountMinor: 10810 }], intent: 'post_payment', idempotencyKey: 'pos-pr-pay' });
    return { workspaceId: fx.workspaceId, paymentId: pay.paymentId ?? pay.payment.id, idempotencyKey: 'pos-pr-1' };
  },
  // (R04 end)

  // --- R05, vouchers (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // A value voucher sold for cash: Kasse to 2030 (created on first use), no VAT.
  sell_voucher: (fx) => {
    const actor = fx.deps.actor;
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'vouchers.enabled', value: 'on', reason: 'conformance', idempotencyKey: 'vou-on' });
    fx.deps.actor = actor;
    return { workspaceId: fx.workspaceId, day: '2026-03-02', number: 'G-0001', amountMinor: 5000, kind: 'value', tender: 'cash', idempotencyKey: 'voucher-1' };
  },
  // (R05 end)

  // --- R06, several Kassen, people and rights (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // Each scenario switches the book to several Kassen (cash.registers=several, D243 k2's alternative) and
  // drives the real path: the create materialises the default Kasse on 1000 and creates 1001; the change,
  // the archive and the return act on a really-stored second Kasse; the transfer books one balanced entry
  // from the default Kasse (funded by a real sale on 1000) into a Tresor.
  create_cash_register: (fx) => {
    fx.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'ccr-set' });
    return { workspaceId: fx.workspaceId, name: 'Markt', idempotencyKey: 'ccr-1' };
  },
  update_cash_register: (fx) => {
    fx.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'ucr-set' });
    const made = fx.call('create_cash_register', { name: 'Markt', idempotencyKey: 'ucr-seed' });
    return { workspaceId: fx.workspaceId, registerId: made.registerId, name: 'Markt Bärenplatz', floatMinor: 20000, idempotencyKey: 'ucr-1' };
  },
  archive_cash_register: (fx) => {
    fx.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'acr-set' });
    const made = fx.call('create_cash_register', { name: 'Markt', idempotencyKey: 'acr-seed' });
    return { workspaceId: fx.workspaceId, registerId: made.registerId, idempotencyKey: 'acr-1' };
  },
  unarchive_cash_register: (fx) => {
    fx.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'xcr-set' });
    const made = fx.call('create_cash_register', { name: 'Markt', idempotencyKey: 'xcr-seed' });
    fx.call('archive_cash_register', { registerId: made.registerId, idempotencyKey: 'xcr-arch' });
    return { workspaceId: fx.workspaceId, registerId: made.registerId, idempotencyKey: 'xcr-1' };
  },
  transfer_cash: (fx) => {
    fx.call('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: 'tc-set' });
    fx.call('post_entry', {
      date: '2026-03-02',
      description: 'Barverkauf',
      source: 'manual',
      lines: [{ account: fx.accId('1000'), debit: 50000 }, { account: fx.accId('3200'), credit: 50000 }],
      idempotencyKey: 'tc-fund',
    });
    const safe = fx.call('create_cash_register', { name: 'Tresor', kind: 'safe', idempotencyKey: 'tc-safe' });
    return { workspaceId: fx.workspaceId, fromRegisterId: 'default', toRegisterId: safe.registerId, amountMinor: 30000, date: '2026-03-02', idempotencyKey: 'tc-1' };
  },
  // (R06 end)

  // --- R07, reports, procedure and agent (D243). Write scenarios between this banner and its end marker. -------------------------------------------------
  // (R07 end)

  // --- A33, EBICS bank channel -----------------------------------------------------------------
  // No EBICS transport is wired in the conformance context, so every A33 write returns its honest
  // OSS-core outcome (ok:true): connect generates keys + files the INI letter locally (keys_generated),
  // sync degrades to needs_bank_transport, transmit with no channel routed degrades to
  // needs_bank_channel, and disconnect(retire) is purely local. The full network ceremony + transmit +
  // rejection paths live in `test/banking/ebics-channel.test.mjs` against an in-process mock host.
  bank_channel_connect: (fx) => {
    const bankAccountId = bankAccount(fx, 'ebc');
    return {
      workspaceId: fx.workspaceId,
      host: { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER01', userId: 'USER0001' },
      routeBankAccountIds: [bankAccountId],
      confirm: true,
      idempotencyKey: 'ebc-1',
    };
  },

  bank_sync: (fx) => {
    const bankAccountId = bankAccount(fx, 'ebs');
    const c = fx.call('bank_channel_connect', {
      host: { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER02', userId: 'USER0002' },
      routeBankAccountIds: [bankAccountId],
      confirm: true,
      idempotencyKey: 'ebs-conn',
    });
    return { workspaceId: fx.workspaceId, connectionId: c.connectionId, idempotencyKey: 'ebs-1' };
  },

  payment_batch_transmit: (fx) => {
    const { batchId } = batchReady(fx, 'ebt');
    fx.call('generate_pain001', { workspaceId: fx.workspaceId, batchId, idempotencyKey: 'ebt-gen' });
    return { workspaceId: fx.workspaceId, batchId, confirm: true, idempotencyKey: 'ebt-1' };
  },

  bank_channel_disconnect: (fx) => {
    const bankAccountId = bankAccount(fx, 'ebd');
    const c = fx.call('bank_channel_connect', {
      host: { url: 'https://ebics.example/ebics', hostId: 'EBICSHST', partnerId: 'PARTNER03', userId: 'USER0003' },
      routeBankAccountIds: [bankAccountId],
      confirm: true,
      idempotencyKey: 'ebd-conn',
    });
    return { workspaceId: fx.workspaceId, connectionId: c.connectionId, mode: 'retire', confirm: true, idempotencyKey: 'ebd-1' };
  },

  // --- E00, file management --------------------------------------------------------------------
  // Eight writes, each seeding its own file or folder through E00's own verbs. Two of them are worth
  // reading closely rather than skimming, because the gate's whole-database comparison is what proves
  // them and both would pass a weaker check while being wrong:
  //
  //   `files_upload` writes TWO rows on a real call, a `stored_file` and a `stored_file_blob`, and the
  //   blob is content-addressed. A verb that re-ran instead of replaying its key would leave a second
  //   metadata row pointing at the same blob, which no uniqueness constraint anywhere forbids: the
  //   blob table's PRIMARY KEY would silently absorb the duplicate content and only the snapshot
  //   would notice the duplicated filing.
  //
  //   `files_delete` runs as the fixture's actor, which is `agent`, so BOTH calls take the P8 staging
  //   path and the row is flagged rather than erased. That is the correct thing for this gate to
  //   exercise, because staging is what an agent actually gets; the erasing path, the blob going with
  //   it and the audit row it stamps are asserted in `test/files/` where the actor can be chosen.

  files_upload: (fx) => ({
    workspaceId: fx.workspaceId,
    title: 'Mietvertrag 2026',
    filename: 'mietvertrag.pdf',
    mime: 'application/pdf',
    contentBase64: Buffer.from('%PDF-1.4 Mietvertrag').toString('base64'),
    tags: ['vertrag', '2026'],
    idempotencyKey: 'fu-1',
  }),

  // G18 US-G18.4, the chunk-upload lane. `files_upload_begin` opens a session (one row, idempotent on
  // its key). `files_upload_chunk` seeds a session then appends seq 0 (idempotent: a replay writes no
  // second chunk row). `files_upload_commit` seeds a session + one chunk, then verifies the accumulated
  // sha256 and mints the blob once (a replay returns the same file, minting nothing).
  files_upload_begin: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'gl-export.csv',
    mediaType: 'text/csv',
    sizeBytes: 64,
    intent: 'migration_source',
    idempotencyKey: 'fub-1',
  }),

  files_upload_chunk: (fx) => {
    const begin = fx.call('files_upload_begin', {
      name: 'chunk-src.csv',
      mediaType: 'text/csv',
      sizeBytes: 5,
      intent: 'migration_source',
      idempotencyKey: 'fuc-begin',
    });
    return {
      workspaceId: fx.workspaceId,
      uploadId: begin.uploadId,
      seq: 0,
      contentBase64: Buffer.from('abcde').toString('base64'),
      idempotencyKey: 'fuc-1',
    };
  },

  files_upload_commit: (fx) => {
    const body = Buffer.from('Konto;Soll\n1000;10\n');
    const begin = fx.call('files_upload_begin', {
      name: 'commit-src.csv',
      mediaType: 'text/csv',
      sizeBytes: body.length,
      intent: 'migration_source',
      idempotencyKey: 'fux-begin',
    });
    fx.call('files_upload_chunk', {
      uploadId: begin.uploadId,
      seq: 0,
      contentBase64: body.toString('base64'),
      idempotencyKey: 'fux-chunk',
    });
    return {
      workspaceId: fx.workspaceId,
      uploadId: begin.uploadId,
      sha256: createHash('sha256').update(body).digest('hex'),
      idempotencyKey: 'fux-1',
    };
  },

  files_update: (fx) => {
    const file = storedFile(fx, 'fup');
    return {
      workspaceId: fx.workspaceId,
      fileId: file.id,
      patch: { title: 'Mietvertrag, unterzeichnet', tags: ['vertrag', 'unterzeichnet'] },
      idempotencyKey: 'fup-1',
    };
  },

  files_new_version: (fx) => {
    const file = storedFile(fx, 'fnv');
    return {
      workspaceId: fx.workspaceId,
      fileId: file.id,
      contentBase64: Buffer.from('%PDF-1.4 Mietvertrag Fassung 2').toString('base64'),
      idempotencyKey: 'fnv-1',
    };
  },

  files_link: (fx) => {
    const file = storedFile(fx, 'flk');
    const contact = fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Vermieter AG',
      idempotencyKey: 'flk-contact',
    });
    return {
      workspaceId: fx.workspaceId,
      fileId: file.id,
      entityKind: 'contact',
      entityId: contact.contact.id,
      idempotencyKey: 'flk-1',
    };
  },

  // A file linked to a CONTACT carries no statutory floor (a contact is not a Buchungsbeleg), so this
  // scenario can set any date. The floor itself is exercised in `test/files/retention.test.mjs`, on a
  // file linked to an invoice, where a refusal is the correct answer and a scenario must succeed.
  files_set_retention: (fx) => {
    const file = storedFile(fx, 'fsr');
    return {
      workspaceId: fx.workspaceId,
      fileId: file.id,
      retentionUntil: '2036-12-31',
      idempotencyKey: 'fsr-1',
    };
  },

  files_delete: (fx) => {
    const file = storedFile(fx, 'fdl');
    return { workspaceId: fx.workspaceId, fileId: file.id, idempotencyKey: 'fdl-1' };
  },

  // N02 (D183): a one-time drop link onto a posted entry. One row per key; the replay answers the
  // minting call's memo (the same link and token), so a second call writes nothing.
  files_drop_link: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'fdk-seed'));
    return {
      workspaceId: fx.workspaceId,
      target: { kind: 'journal_entry', id: posted.entryId },
      idempotencyKey: 'fdk-1',
    };
  },

  folders_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    name: 'Verträge',
    idempotencyKey: 'fo-1',
  }),

  folders_delete: (fx) => {
    const folder = fx.call('folders_upsert', { name: 'Leerer Ordner', idempotencyKey: 'fod-seed' });
    return { workspaceId: fx.workspaceId, folderId: folder.folder.id, idempotencyKey: 'fod-1' };
  },

  // --- E01, e-signature --------------------------------------------------------------------------
  // Six writes over E00 files. Two are worth reading closely: `sign_requests_send` succeeds only
  // because the scenario wires a `signTransmitter` into the deps (the `send_invoice` visible-
  // transport rule: the MIT core ships none, and without one the verb honestly refuses with
  // `needs_provider`, which rule 8 would report as a scenario that cannot succeed); and
  // `sign_requests_complete` drives the E00 delegation for real, so the replay comparison also
  // proves `files_new_version` minted exactly ONE new version row for two calls.

  sign_requests_create: (fx) => {
    const seed = signRequestSeed(fx, 'src');
    return {
      workspaceId: fx.workspaceId,
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'ses',
      message: 'Bitte Vertrag signieren',
      idempotencyKey: 'src-1',
    };
  },

  sign_requests_send: (fx) => {
    const seed = signRequestSeed(fx, 'sse');
    const req = fx.call('sign_requests_create', {
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'ses',
      idempotencyKey: 'sse-req',
    });
    // The same visible-transport rule as `send_invoice`: the OSS core ships no transmitter, so the
    // scenario injects one into the deps the gate calls with. `confirmed: true` is the P8 half.
    fx.deps.signTransmitter = { transmit: () => ({ ok: true, providerRef: 'prov-sse-1' }) };
    return {
      workspaceId: fx.workspaceId,
      signRequestId: req.signRequestId,
      confirmed: true,
      idempotencyKey: 'sse-1',
    };
  },

  sign_requests_record_event: (fx) => {
    const seed = signRequestSeed(fx, 'sre');
    const req = fx.call('sign_requests_create', {
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'ses',
      idempotencyKey: 'sre-req',
    });
    fx.deps.signTransmitter = { transmit: () => ({ ok: true, providerRef: 'prov-sre-1' }) };
    fx.call('sign_requests_send', { signRequestId: req.signRequestId, confirmed: true, idempotencyKey: 'sre-send' });
    return {
      workspaceId: fx.workspaceId,
      signRequestId: req.signRequestId,
      status: 'viewed',
      idempotencyKey: 'sre-1',
    };
  },

  // The manual/no-provider path (US-E01.4): the request never left `draft`, and completion is the
  // `draft -> signed` edge with the wet-ink scan. `originalSha256` anchors the requested version.
  sign_requests_complete: (fx) => {
    const seed = signRequestSeed(fx, 'sco');
    const req = fx.call('sign_requests_create', {
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'qes',
      idempotencyKey: 'sco-req',
    });
    return {
      workspaceId: fx.workspaceId,
      signRequestId: req.signRequestId,
      signedContentBase64: Buffer.from('%PDF-1.4 sco signiert').toString('base64'),
      originalSha256: seed.sha256,
      idempotencyKey: 'sco-1',
    };
  },

  sign_requests_withdraw: (fx) => {
    const seed = signRequestSeed(fx, 'swi');
    const req = fx.call('sign_requests_create', {
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'ses',
      idempotencyKey: 'swi-req',
    });
    fx.deps.signTransmitter = { transmit: () => ({ ok: true, providerRef: 'prov-swi-1' }) };
    fx.call('sign_requests_send', { signRequestId: req.signRequestId, confirmed: true, idempotencyKey: 'swi-send' });
    return { workspaceId: fx.workspaceId, signRequestId: req.signRequestId, idempotencyKey: 'swi-1' };
  },

  sign_requests_delete_draft: (fx) => {
    const seed = signRequestSeed(fx, 'sdd');
    const req = fx.call('sign_requests_create', {
      fileId: seed.fileId,
      signerContactId: seed.signerContactId,
      signatureLevel: 'ses',
      idempotencyKey: 'sdd-req',
    });
    return { workspaceId: fx.workspaceId, signRequestId: req.signRequestId, idempotencyKey: 'sdd-1' };
  },

  // --- F02, customer portal ----------------------------------------------------------------------
  // Five writes. Three are operator verbs over a `portal_grant`. The last two are TOKEN-authenticated
  // and pre-workspace, so each mints its token through `portal_grant_create` (returned once as
  // `tokenOnce`): `portal_resolve` STAMPS `last_resolved_at` and appends the revDSG access-trail row on
  // every read-through (a write, not a read: it records that the token was seen), and
  // `portal_quote_accept` drives C02's real accept through the token. The extra `workspaceId` `fx.call`
  // binds is harmless: the depsAction reads the token, never the tenant. D157: a draft opens nothing,
  // so the two token scenarios SEND the grant (confirmed) before they resolve or accept through it.
  portal_grant_create: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Portal AG', idempotencyKey: 'pgc-contact' });
    return {
      workspaceId: fx.workspaceId,
      contactId: c.contact.id,
      scopes: [{ kind: 'all_invoices' }],
      expiresAt: '2027-01-31',
      idempotencyKey: 'pgc-1',
    };
  },

  portal_grant_send: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Portal-Send AG', idempotencyKey: 'pgs-contact' });
    const g = fx.call('portal_grant_create', {
      contactId: c.contact.id,
      scopes: [{ kind: 'all_invoices' }],
      expiresAt: '2027-01-31',
      idempotencyKey: 'pgs-grant',
    });
    // P8: the outbound half is confirm-gated. The OSS core wires no transport, so this degrades to
    // sent:false/reason:cloud_tier and activates the grant (draft -> active), idempotent on replay.
    return { workspaceId: fx.workspaceId, grantId: g.grantId, confirmed: true, idempotencyKey: 'pgs-1' };
  },

  portal_grant_revoke: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Portal-Revoke AG', idempotencyKey: 'pgr-contact' });
    const g = fx.call('portal_grant_create', {
      contactId: c.contact.id,
      scopes: [{ kind: 'all_invoices' }],
      expiresAt: '2027-01-31',
      idempotencyKey: 'pgr-grant',
    });
    return { workspaceId: fx.workspaceId, grantId: g.grantId, idempotencyKey: 'pgr-1' };
  },

  portal_resolve: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Portal-Resolve AG', idempotencyKey: 'pres-contact' });
    const g = fx.call('portal_grant_create', {
      contactId: c.contact.id,
      scopes: [{ kind: 'all_invoices' }],
      expiresAt: '2027-01-31',
      idempotencyKey: 'pres-grant',
    });
    fx.call('portal_grant_send', { grantId: g.grantId, confirmed: true, idempotencyKey: 'pres-send' });
    // Token-authenticated, pre-workspace: the grant binds the tenant, so no workspaceId is passed. The
    // double-call gate re-runs this write (it carries no key) and skips the audit tables; the frozen
    // clock stamps the same last_resolved_at both times, so the business row does not move.
    return { token: g.tokenOnce };
  },

  portal_quote_accept: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Portal-Accept AG', idempotencyKey: 'pqa-contact' });
    const q = fx.call('quotes_create', { contactId: c.contact.id, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 20000 }], idempotencyKey: 'pqa-quote' });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'pqa-send' });
    const g = fx.call('portal_grant_create', {
      contactId: c.contact.id,
      scopes: [{ kind: 'quote', id: q.document.id }],
      expiresAt: '2027-01-31',
      idempotencyKey: 'pqa-grant',
    });
    fx.call('portal_grant_send', { grantId: g.grantId, confirmed: true, idempotencyKey: 'pqa-send-grant' });
    return { token: g.tokenOnce, quoteId: q.document.id, idempotencyKey: 'pqa-1' };
  },

  // --- F03, vendor portal ------------------------------------------------------------------------
  // Three writes. Two are operator grant wrappers over F02's shared engine (kind=vendor); the third
  // SNAPSHOTS an A14 payment settling an A17 bill into a remittance advice and files an E00 artifact,
  // posting nothing. Each carries an idempotencyKey, so the gate's replay comparison proves the keyed
  // second call touches ZERO rows (the advice's E00 artifact included: the upload is keyed too).
  vendor_portal_grant: (fx) => {
    const v = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Portal AG', idempotencyKey: 'vpg-vendor' });
    return {
      workspaceId: fx.workspaceId,
      contactId: v.contact.id,
      expiresAt: '2027-01-31',
      idempotencyKey: 'vpg-1',
    };
  },

  vendor_portal_revoke: (fx) => {
    const v = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Revoke AG', idempotencyKey: 'vpr-vendor' });
    const g = fx.call('vendor_portal_grant', { contactId: v.contact.id, expiresAt: '2027-01-31', idempotencyKey: 'vpr-grant' });
    return { workspaceId: fx.workspaceId, grantId: g.grantId, idempotencyKey: 'vpr-1' };
  },

  // A real outgoing supplier payment settling a posted A17 bill, then the advice over it. The advice
  // snapshots the A14 allocation figures and files a local E00 artifact; it POSTS NOTHING (the payment
  // was already posted by record_payment). The keyed replay returns the same advice and writes nothing.
  vendor_portal_remittance_create: (fx) => {
    const bill = fx.call('create_vendor_bill', vendorBillInput(fx, 'vprc'));
    fx.call('post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'vprc-post' });
    const paid = fx.call('record_payment', {
      direction: 'outgoing',
      date: '2026-03-20',
      amountMinor: 108100,
      bankAccountId: fx.accId('1020'),
      allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 108100 }],
      intent: 'post_payment',
      idempotencyKey: 'vprc-pay',
    });
    return { workspaceId: fx.workspaceId, paymentId: paid.paymentId, idempotencyKey: 'vprc-1' };
  },

  // --- A25, review & export ----------------------------------------------------------------------
  // Four writes, each on a REAL posted entry (seeded through post_entry, never a faked row), so the
  // gate's replay comparison proves what matters here: a review verb appends exactly one
  // entry_review event on the first call and NOTHING on the keyed second call, and the journal
  // tables it annotates never move at all. The dedicated sidecar tripwire (journal bytes identical
  // across every review verb, cross-tenant isolation, prepare's no-duplicate re-run) lives in
  // test/review/.

  comment_entry: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'ce-seed'));
    return {
      workspaceId: fx.workspaceId,
      entryId: posted.entryId,
      text: 'Wozu gehört dieser Beleg?',
      idempotencyKey: 'ce-1',
    };
  },

  withdraw_note: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'wn-seed'));
    const note = fx.call('comment_entry', { entryId: posted.entryId, text: 'Wozu?', idempotencyKey: 'wn-c' });
    return { workspaceId: fx.workspaceId, reviewId: note.reviewId, idempotencyKey: 'wn-1' };
  },

  flag_entry: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'fe-seed'));
    return {
      workspaceId: fx.workspaceId,
      entryId: posted.entryId,
      reason: 'Beleg fehlt',
      idempotencyKey: 'fe-1',
    };
  },

  approve_entry: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'ae-seed'));
    return { workspaceId: fx.workspaceId, entryId: posted.entryId, idempotencyKey: 'ae-1' };
  },

  // Two entries, each with the token `review_checks` answered for it: two events on the first call, none on the second.
  approve_entries: (fx) => {
    fx.call('post_entry', manualPost(fx.accId, 'aes-1'));
    fx.call('post_entry', manualPost(fx.accId, 'aes-2', 7000));
    const list = fx.call('review_checks', { period: '2026-03' });
    return { workspaceId: fx.workspaceId, entries: list.entries.map((e) => ({ entryId: e.entryId, seen: e.seen })), idempotencyKey: 'aes-k' };
  },

  unflag_entry: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'ue-seed'));
    fx.call('flag_entry', { entryId: posted.entryId, idempotencyKey: 'ue-flag' });
    return { workspaceId: fx.workspaceId, entryId: posted.entryId, idempotencyKey: 'ue-1' };
  },

  // The period holds one posted entry and one flagged anomaly shape (a line with no tax code on an
  // account carrying a VAT default), so prepare does real work: it writes at least one machine flag
  // on the first call and replays the stored packet on the second, leaving the database untouched.
  prepare_period: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'pp-vc' });
    fx.call('account_set_tax_default', { accountId: fx.accId('6500'), taxCode: 'VST-M' });
    fx.call('post_entry', manualPost(fx.accId, 'pp-seed'));
    return { workspaceId: fx.workspaceId, period: '2026-03', idempotencyKey: 'pp-1' };
  },

  // --- A26, agent bookkeeping ------------------------------------------------------------------
  // The dial write. `manage_agent_dial` is owner-only, and the fixture actor resolves as owner on an
  // unprovisioned workspace, so the call is permitted; the double-call proves the keyed replay writes
  // nothing the second time.
  set_agent_dial: (fx) => {
    // F1: a dial write is a HUMAN act and the governed agent seat is refused (cannot_self_grant /
    // the A24 step-0 denial), so this scenario runs its fixture as the studio seat.
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'sad-1' };
  },

  // Approve replays the drafted verb through the shared dispatch as the approver and marks the row
  // executed. The seeded row's drafting actor differs from the approver, so it is not a self-approve.
  // Key-exempt: the actionId IS the key, so the second call finds it executed and replays the stored
  // result, moving nothing (the underlying config write also carries its own key).
  approve_drafted_action: (fx) => {
    // F1: approve rides manage_agent_dial, which the agent seat never holds; the approver is human.
    fx.deps.actor = 'studio';
    const id = seedDraftedAction(fx, 'aa-approve', 'set_aging_bucket_config', {
      workspaceId: fx.workspaceId,
      boundariesDays: [30, 60, 90],
      idempotencyKey: 'aa-approve-inner',
    });
    return { workspaceId: fx.workspaceId, actionId: id };
  },

  // N01 (US-N01.7): two Vorschläge approved in ONE call, each id ONE approve_drafted_action. Key-exempt like
  // the single verb: the ids are the keys, and the second call answers already_resolved for both.
  approve_drafted_actions: (fx) => {
    // N01 critic: only bank-line decisions are batched, so the two Vorschläge book two real lines.
    const bankAccountId = bankAccount(fx, 'aas');
    fx.call('import_bank_statement', {
      bankAccountId,
      content: 'Datum;Text;Betrag\n02.03.2026;Papeterie Lindenhof;-25.00\n03.03.2026;Kontoführung März;-12.00\n',
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: 'aas-csv',
    });
    const lines = fx.deps.store.db.prepare('SELECT id, amount_minor FROM bank_txn WHERE workspace_id = ? AND bank_account_id = ? ORDER BY booking_date').all(fx.workspaceId, bankAccountId);
    const ids = lines.map((line, i) =>
      seedDraftedAction(fx, `aas-${i}`, 'book_bank_line', {
        workspaceId: fx.workspaceId,
        bankTxnId: line.id,
        target: { kind: 'accounts', legs: [{ accountId: fx.accId('6500'), amountMinor: Math.abs(line.amount_minor) }] },
        idempotencyKey: `aas-${i}-inner`,
      }),
    );
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, ids };
  },

  // D196 item 9: two Vorschläge rejected in ONE call with one reason, each id ONE reject_drafted_action.
  // Key-exempt like the single verb: the ids are the keys, and the second call answers already_rejected for
  // both. The decider is a person (the single verb's scenario); the agent under the grant is the D196 suite's.
  reject_drafted_actions: (fx) => {
    fx.deps.actor = 'studio';
    const ids = [0, 1].map((i) =>
      seedDraftedAction(fx, `ras-${i}`, 'set_aging_bucket_config', {
        workspaceId: fx.workspaceId,
        boundariesDays: [30, 60, 90 + i],
        idempotencyKey: `ras-${i}-inner`,
      }),
    );
    return { workspaceId: fx.workspaceId, ids, reason: 'Neue Regeln: die Staffelung schlage ich neu vor.' };
  },

  // Picks u3 and u4: one posted entry taken back by its own reverse_entry. The second call finds it reversed and
  // answers alreadyUndone, so nothing moves twice.
  undo_bookings: (fx) => {
    fx.deps.actor = 'studio';
    const posted = fx.call('post_entry', manualPost(fx.accId, 'ub-seed'));
    return { workspaceId: fx.workspaceId, entryIds: [posted.entryId] };
  },
  // N01 (US-N01.9): the dispatcher runs post_entry by name; the inner verb carries its own key, so the
  // replay replays the inner post and moves nothing. Pre-workspace itself (the tenant is the args').
  call_tool: (fx) => {
    fx.deps.actor = 'studio';
    return { name: 'post_entry', args: { workspaceId: fx.workspaceId, ...manualPost(fx.accId, 'ct-1') } };
  },

  reject_drafted_action: (fx) => {
    // F1: reject rides manage_agent_dial too; the decider is human. The reason (F-08, J5.6) rides
    // along so the scenario exercises the stored sentence, not only the status flip.
    fx.deps.actor = 'studio';
    const id = seedDraftedAction(fx, 'aa-reject', 'set_aging_bucket_config', {
      workspaceId: fx.workspaceId,
      boundariesDays: [30, 60, 90],
      idempotencyKey: 'aa-reject-inner',
    });
    return { workspaceId: fx.workspaceId, actionId: id, reason: 'Falsche Staffelung, bitte 30/60/90/120.' };
  },

  // A35's composer verb (D90 D-1): needs the registered stub runtime (the E05/E06 scenario door).
  // It persists the prose turn and executes ONE read (ledger_qa here); the keyed double-call proves
  // the replay writes no second turn and no second call row.
  agent_ask: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    return { workspaceId: fx.workspaceId, text: 'Wie hoch ist der Umsatz?', idempotencyKey: 'ask-1' };
  },

  // A35's prose erasure (D90 D-5): seeds a session WITH prose through agent_ask, then clears it.
  // The keyed double-call settles; the call trace stays (asserted in test/agent/trace.test.mjs).
  agent_prose_delete: (fx) => {
    // F1: the erasure rides manage_agent_dial; the asker can be anyone with read_books, so the
    // fixture asks first and then flips to the human decider for the delete under test.
    registerRuntime(stubAdapter(), stubManifest());
    const asked = fx.call('agent_ask', { workspaceId: fx.workspaceId, text: 'Wie hoch ist der Umsatz?', idempotencyKey: 'apd-seed' });
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, sessionId: asked.sessionId, idempotencyKey: 'apd-1' };
  },

  // A36 §4.7 (D150): the confirmation that a CHAINED statement gap holds nothing. A real gap in the
  // books (statements 1 and 3 imported by hand, 3 opening on 1's close): the confirm appends ONE ack row
  // and its replay none. The withdrawal appends one more row beside it, never touching the confirm.
  // The confirmation is a person's act, so these run as the Studio seat (`chainedGapAccount` sets it).
  // The shared restore worlds (`test/data/restore-worlds.mjs`) drive every scenario in ONE fixture and
  // put the fixture's seat back before each one, so a seat switch here never leaks into a later scenario.
  confirm_statement_gap: (fx) => {
    const gap = chainedGapAccount(fx, 'csg');
    return { workspaceId: fx.workspaceId, ...gap, reason: 'Tag ohne Buchungen', confirmed: true, idempotencyKey: 'csg-1' };
  },

  revoke_statement_gap_confirmation: (fx) => {
    const gap = chainedGapAccount(fx, 'rsg');
    fx.call('confirm_statement_gap', { ...gap, reason: 'Tag ohne Buchungen', confirmed: true, idempotencyKey: 'rsg-confirm' });
    return { workspaceId: fx.workspaceId, ...gap, reason: 'doch eine Buchung gefunden', confirmed: true, idempotencyKey: 'rsg-1' };
  },

  // --- N04 (D183), Autopilot. As with the gap confirmation: a
  // grant and a direct-posting schedule are a PERSON's act (the engine refuses a governed seat), so these
  // run as the Studio seat (`earnedRule` / `rentVorlage` set it). The grant is driven over a REAL earned rule:
  // a Buchungsregel whose proposal three lines were booked exactly as (a person's clean uses).
  set_rule_autobook_ceiling: (fx) => {
    const ruleId = earnedRule(fx, 'src');
    fx.call('grant_rule_autobook', { standardId: ruleId, idempotencyKey: 'src-grant' });
    return { workspaceId: fx.workspaceId, standardId: ruleId, ceilingMinor: 45000, idempotencyKey: 'src-1' };
  },
  grant_rule_autobook: (fx) => {
    const ruleId = earnedRule(fx, 'gra');
    return { workspaceId: fx.workspaceId, standardId: ruleId, idempotencyKey: 'gra-1' };
  },

  revoke_rule_autobook: (fx) => {
    const ruleId = earnedRule(fx, 'rva');
    fx.call('grant_rule_autobook', { standardId: ruleId, idempotencyKey: 'rva-grant' });
    return { workspaceId: fx.workspaceId, standardId: ruleId, idempotencyKey: 'rva-1' };
  },

  // "Gesehen" on a digest day: one row per (kind, ref), a pure UI state of the workspace. Key-exempt
  // (absolute: closing a closed day is the same closed day). A schedule note's close is driven by the suite
  // (test/banking/n04-autopilot.test.mjs), which needs the scheduler's run to exist first.
  // Critic N04 F3: closing a card for everyone is a PERSON's act, so it runs as the Studio seat too.
  autopilot_mark_seen: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, kind: 'digest', ref: '2026-07-16' };
  },

  // O00 (D199): the install's What's new marker. The scenario's faces have no support folder, so the verb
  // answers persisted: false and writes nothing; `test/releases/whats-new.test.mjs` drives the write in a temp
  // folder. Key-exempt (absolute: marking the running version seen twice is the same marker).
  whats_new_mark_seen: (fx) => ({ workspaceId: fx.workspaceId }),
  // O01 §2d (the pick of 26.12.2026): the two acts of a person on the install of a repair. The scenario's book has no
  // warning, so both answer state none and write nothing; `test/releases/repair-install.test.mjs` drives them with a
  // warning, an installer and every seat. Key-exempt (absolute: starting a started install is the same install).
  repair_install_start: (fx) => ({ workspaceId: fx.workspaceId }),
  repair_install_cancel: (fx) => ({ workspaceId: fx.workspaceId }),


  // --- A41.3 re-cut v2 (D184): the person's receipt verbs. Each is a PERSON's act (the engine refuses a
  // governed seat human_only), so these run as the Studio seat (`assignableReceipt` sets it). The receipt is a
  // real capture under review (the QR-bill fixture, so it states an amount), the line a real open debit line.
  assign_beleg: (fx) => {
    const r = assignableReceipt(fx, 'asb');
    return { workspaceId: fx.workspaceId, bankTxnId: r.bankTxnId, fileIds: [r.fileId], idempotencyKey: 'asb-1' };
  },

  // A41.3 follow-ups: a person's file dropped on an open line, after its files_upload (the D142 first call); it
  // states no amount, so the line's amount is the person's.
  assign_beleg_file: (fx) => {
    fx.deps.actor = 'studio';
    const line = importedPartyLine(fx, 'abf', 5000, 'DBIT');
    const up = fx.call('files_upload', { contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x41, 0x42, 0x46]).toString('base64'), mime: 'image/png', filename: 'abf.png', title: 'Beleg', idempotencyKey: 'abf-up' });
    return { workspaceId: fx.workspaceId, bankTxnId: line.bankTxnId, fileId: up.file.id, idempotencyKey: 'abf-1' };
  },

  release_beleg: (fx) => {
    const r = assignableReceipt(fx, 'rlb');
    fx.call('assign_beleg', { bankTxnId: r.bankTxnId, fileIds: [r.fileId], idempotencyKey: 'rlb-assign' });
    return { workspaceId: fx.workspaceId, bankTxnId: r.bankTxnId, idempotencyKey: 'rlb-1' };
  },

  confirm_capture_figures: (fx) => {
    fx.deps.actor = 'studio';
    const captureId = seedCapture(fx, 'ccf');
    // The person confirms what they SAW: the capture's bytes and engine fields, as get_capture answers them.
    const seen = fx.call('get_capture', { captureId }).capture;
    return { workspaceId: fx.workspaceId, captures: [{ captureId, expected: { sha256: seen.sha256, fields: seen.engineFields } }], idempotencyKey: 'ccf-1' };
  },

  set_vorlage_schedule: (fx) => {
    const vorlageId = rentVorlage(fx, 'svs');
    return { workspaceId: fx.workspaceId, vorlageId, every: 'month', anchorDay: 31, start: '2026-08-01', mode: 'post', asks: { 0: 250000 }, idempotencyKey: 'svs-1' };
  },

  clear_vorlage_schedule: (fx) => {
    const vorlageId = rentVorlage(fx, 'cvs');
    const set = fx.call('set_vorlage_schedule', { vorlageId, every: 'quarter', anchorDay: 15, start: '2026-08-01', asks: { 0: 250000 }, idempotencyKey: 'cvs-set' });
    return { workspaceId: fx.workspaceId, scheduleId: set.schedule.scheduleId, idempotencyKey: 'cvs-1' };
  },

  // --- G10, migration maps ---------------------------------------------------------------------
  // Every scenario seeds its `migration_plan` row directly: the verb that creates a plan is G09's
  // (next wave), so the precondition is seeded through the store the way `seedDraftedAction` seeds
  // A26's inbox. The map itself is exercised through G10's own verbs against the workspace's REAL
  // chart and REAL tax codes, so target validation is on the true path, not a fixture of it.
  //
  // The account map deliberately carries one MAPPED account with a balance, one UNMAPPED zero-
  // balance account (ignorable, so the save is legal and `complete` is still false), because a
  // scenario that only ever saved a trivially complete map would leave the blocking read model
  // undriven over the wire.
  migration_set_map: (fx) => {
    seedMigrationPlan(fx, 'plan-msm');
    return {
      workspaceId: fx.workspaceId,
      planId: 'plan-msm',
      kind: 'account',
      entries: [
        { source: '1010', sourceName: 'Kasse Hauptsitz', balanceMinor: 250000, target: '1000' },
        { source: '9999', sourceName: 'Stillgelegtes Konto', balanceMinor: 0, target: null },
      ],
      idempotencyKey: 'msm-1',
    };
  },

  // Saves a template FROM a real map (set through the verb, not a row), so the snapshot path and
  // the client-figure stripping both run; the double-call replays the key and mints no second row.
  migration_save_map_template: (fx) => {
    seedMigrationPlan(fx, 'plan-mst');
    fx.call('migration_set_map', {
      planId: 'plan-mst',
      kind: 'account',
      entries: [{ source: '1010', sourceName: 'Kasse', balanceMinor: 120000, target: '1000' }],
      idempotencyKey: 'mst-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      planId: 'plan-mst',
      name: 'Standard Kassen-Zuordnung',
      sourceSystem: 'csv',
      kinds: ['account'],
      idempotencyKey: 'mst-1',
    };
  },

  // Applies a template saved from one plan onto a SECOND plan whose map has the same source
  // unmapped plus one source the template does not cover, so applied[] and new[] are both real.
  migration_apply_map_template: (fx) => {
    seedMigrationPlan(fx, 'plan-mat-a');
    fx.call('migration_set_map', {
      planId: 'plan-mat-a',
      kind: 'account',
      entries: [{ source: '1010', sourceName: 'Kasse', target: '1000' }],
      idempotencyKey: 'mat-map-a',
    });
    const saved = fx.call('migration_save_map_template', {
      planId: 'plan-mat-a',
      name: 'Kassen-Vorlage',
      sourceSystem: 'csv',
      kinds: ['account'],
      idempotencyKey: 'mat-tpl',
    });
    seedMigrationPlan(fx, 'plan-mat-b');
    fx.call('migration_set_map', {
      planId: 'plan-mat-b',
      kind: 'account',
      entries: [
        { source: '1010', sourceName: 'Kasse', balanceMinor: 50000, target: null },
        { source: '1021', sourceName: 'Zweitbank', balanceMinor: 0, target: null },
      ],
      idempotencyKey: 'mat-map-b',
    });
    return {
      workspaceId: fx.workspaceId,
      planId: 'plan-mat-b',
      templateId: saved.templateId,
      idempotencyKey: 'mat-1',
    };
  },

  // --- G09, the migration harness --------------------------------------------------------------
  // Every scenario drives the REAL plan/step verbs (the plan-creating verb is G09's now). The two
  // that need a committed or checked step use `contacts` (non-money, a real idempotent commit of
  // zero rows: the step has no linked source file, so the commit routes through `contacts_import`
  // with an empty batch and the double-call replays its key) and `opening_balances` (money-path:
  // the commit draft-stages without an approval, which is what leaves the step `checked` with the
  // hash `migration_record_approval` then binds to). A past Übernahmestichtag avoids cutover_in_future.
  migration_create_plan: (fx) => ({
    workspaceId: fx.workspaceId,
    sourceSystem: 'bexio',
    cutoverDate: '2020-01-01',
    localePack: 'ch',
    idempotencyKey: 'mcp-1',
  }),

  migration_set_scope: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'mss-plan',
    }).planId;
    return { workspaceId: fx.workspaceId, planId, classes: [{ dataClass: 'contacts', include: true }], idempotencyKey: 'mss-1' };
  },

  migration_trial_load_step: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mtl', 'contacts');
    return { workspaceId: fx.workspaceId, planId, stepId, idempotencyKey: 'mtl-1' };
  },

  migration_commit_step: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mcs', 'contacts');
    fx.call('migration_trial_load_step', { planId, stepId, idempotencyKey: 'mcs-trial' });
    return { workspaceId: fx.workspaceId, planId, stepId, idempotencyKey: 'mcs-1' };
  },

  // G21: import one open AR item as an origin=migrated document that posts NOTHING. Seeds VAT (so the
  // tax code resolves), a customer and a plan; the row carries the source number and its resolved
  // tax as a stored value (P6). The double-call the gate performs proves §H-IDEMPOTENT on the key
  // (one document per source item, never two). preview_open_items is a READ, so it needs no scenario.
  import_open_items: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Übernahme AG', idempotencyKey: 'ioi-ct' });
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'ioi-plan',
    }).planId;
    return {
      workspaceId: fx.workspaceId,
      planId,
      side: 'ar',
      rows: [
        {
          contactId: c.contact.id,
          number: 'SRC-OI-1',
          issueDate: '2019-12-01',
          dueDate: '2020-01-15',
          currency: 'CHF',
          lines: [{ description: 'Übernommene Rechnung', netMinor: 100000, taxMinor: 7700, taxCode: 'UST81', supplyDate: '2019-12-01' }],
        },
      ],
      idempotencyKey: 'ioi-1',
    };
  },

  // D156 Q6: dial-governed under `go-live`. This scenario drives the registry face, where the verb
  // runs; over the transport an agent seat's call drafts and the approval replays as the human
  // (test/agent/dial-covers-irreversible.test.mjs drives that face from this same scenario).
  migration_record_approval: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mra', 'opening_balances');
    fx.call('migration_trial_load_step', { planId, stepId, idempotencyKey: 'mra-trial' });
    const staged = fx.call('migration_commit_step', { planId, stepId, idempotencyKey: 'mra-commit' });
    // D284 dec-6: the approval is the human sign-off (an agent seat is refused person_only).
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, planId, stepId, checkHash: staged.checkHash, idempotencyKey: 'mra-1' };
  },

  migration_rollback_step: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mrb', 'contacts');
    fx.call('migration_trial_load_step', { planId, stepId, idempotencyKey: 'mrb-trial' });
    fx.call('migration_commit_step', { planId, stepId, idempotencyKey: 'mrb-commit' });
    return { workspaceId: fx.workspaceId, planId, stepId, confirmed: true, idempotencyKey: 'mrb-1' };
  },

  migration_abandon_plan: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'mab-plan',
    }).planId;
    return { workspaceId: fx.workspaceId, planId, confirmed: true, idempotencyKey: 'mab-1' };
  },

  // migration_close_plan (G18 R4) is legal only from `live` with every step terminal. The trial-run
  // verbs cannot drive a plan to `live` without a full go-live, so the scenario stands the plan and
  // its one step in the terminal shape directly (the way seedMigrationPlan seeds a plan row), then
  // closes it. The double-call proves §H-IDEMPOTENT on the close.
  migration_close_plan: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mcl', 'contacts');
    fx.deps.store.db.prepare("UPDATE migration_step SET status = 'skipped' WHERE id = ? AND workspace_id = ?").run(stepId, fx.workspaceId);
    fx.deps.store.db.prepare("UPDATE migration_plan SET status = 'live' WHERE id = ? AND workspace_id = ?").run(planId, fx.workspaceId);
    return { workspaceId: fx.workspaceId, planId, confirmed: true, idempotencyKey: 'mcl-1' };
  },

  // --- G19, the extraction companion -------------------------------------------------------------
  // Both writes run over a bexio plan (whose guide has known item ids). set_manifest instantiates
  // from the guide; set_manifest_item records one item, exercised over the instantiated manifest.
  // The double-call the gate performs proves §H-IDEMPOTENT on each write's key.
  migration_set_manifest: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'bexio',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'msm-plan',
    }).planId;
    return { workspaceId: fx.workspaceId, planId, sourceAccessUntil: '2020-06-01', idempotencyKey: 'msm-1' };
  },

  migration_set_manifest_item: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'bexio',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'msmi-plan',
    }).planId;
    fx.call('migration_set_manifest', { planId, idempotencyKey: 'msmi-manifest' });
    return { workspaceId: fx.workspaceId, planId, itemId: 'contacts', status: 'exported', rowCount: 12, idempotencyKey: 'msmi-1' };
  },

  // --- G20, implementation projects --------------------------------------------------------------
  // Every write runs over a project created on a FUTURE cutover (the fixture clock is 2026-07-16, so
  // 2027-06-30 avoids cutover_in_past) with the effektiv method (so a 2027-Q2 window aligns). The
  // sign-off scenario runs as the STUDIO seat, because a sign-off is a human act the agent seat is
  // refused (signoff_needs_human, US-G20.5). The parallel declare/check run over the empty book, so a
  // declared 0 passes to the Rappen. Each double-call proves §H-IDEMPOTENT on the key.
  implementation_project_create: (fx) => ({
    workspaceId: fx.workspaceId,
    sourceSystem: 'bexio',
    cutoverDate: '2027-06-30',
    mwstMethod: 'effektiv',
    idempotencyKey: 'ipc-1',
  }),

  implementation_runbook_instantiate: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'iri-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId, templateId: 'w3_cutover', idempotencyKey: 'iri-1' };
  },

  implementation_task_set: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'its-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId, fields: { phase: 'discovery', title: 'Exportliste anlegen', ownerKind: 'agent' }, idempotencyKey: 'its-1' };
  },

  implementation_decision_record: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'idr-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId, title: 'Stichtag verschoben', context: 'Quellsystem noch nicht bereit', decision: 'Neuer Stichtag 2027-07-31', idempotencyKey: 'idr-1' };
  },

  implementation_signoff_record: (fx) => {
    // A sign-off is a HUMAN act: the studio seat, not the agent (signoff_needs_human).
    fx.deps.actor = 'studio';
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'isr-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId, kind: 'conversion_date', evidenceRef: 'beleg-freigabe-2027-06-30', idempotencyKey: 'isr-1' };
  },

  implementation_parallel_declare: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ipd-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId, period: '2027-Q2', figures: [{ kind: 'trial_balance', ref: '1020', declaredRappen: 0 }], idempotencyKey: 'ipd-1' };
  },

  implementation_parallel_check: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ipk-proj' }).projectId;
    fx.call('implementation_parallel_declare', { projectId, period: '2027-Q2', figures: [{ kind: 'trial_balance', ref: '1020', declaredRappen: 0 }], idempotencyKey: 'ipk-decl' });
    return { workspaceId: fx.workspaceId, projectId, period: '2027-Q2', idempotencyKey: 'ipk-1' };
  },

  implementation_project_close: (fx) => {
    // Close is legal only from the live phase with the closing sign-offs and terminal Stabilisierung
    // tasks. This scenario stands the project directly in that shape (the migration_close_plan pattern),
    // then closes it; the double-call proves §H-IDEMPOTENT on the close.
    fx.deps.actor = 'studio';
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ipx-proj' }).projectId;
    fx.deps.store.db.prepare("UPDATE implementation_project SET status = 'live' WHERE id = ? AND workspace_id = ?").run(projectId, fx.workspaceId);
    fx.call('implementation_signoff_record', { projectId, kind: 'parallel_run_close', evidenceRef: 'parallellauf-2027', idempotencyKey: 'ipx-src-close' });
    fx.call('implementation_signoff_record', { projectId, kind: 'source_cancellation', evidenceRef: 'aufbewahrungsbuendel-2027', idempotencyKey: 'ipx-src-cancel' });
    return { workspaceId: fx.workspaceId, projectId, confirmed: true, idempotencyKey: 'ipx-1' };
  },

  // --- G22, checklists ------------------------------------------------------------------------------
  // Every scenario walks the real `vat_period` template over a configured effektiv workspace at the
  // fixture clock (2026-07-16), so 2026-Q2 has ended and is startable. The three system checks pass on
  // an empty book (no drafts, nothing on the bank, no missing tax codes), so `vat_return_computed` is
  // the first agent item and completes with the engine-bound return hash.
  checklist_start: (fx) => {
    seedChecklistWorld(fx);
    return { workspaceId: fx.workspaceId, templateId: 'vat_period', period: '2026-Q2', idempotencyKey: 'chk-start-1' };
  },
  // closing_assign (G22 §11.5): a member and a day for one step of an ended month; the double call must leave ONE row.
  closing_assign: (fx) => {
    seedChecklistWorld(fx);
    fx.call('invite_member', { email: 'abschluss@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'cla-inv' });
    const member = fx.call('list_members', {}).members.find((m) => m.email === 'abschluss@beispiel.ch');
    return { workspaceId: fx.workspaceId, period: '2026-06', stepId: 'bank', assigneeUserId: member.userId, dueAt: '2026-07-08', idempotencyKey: 'cla-1' };
  },
  checklist_item_complete: (fx) => {
    const runId = seedChecklistRun(fx, 'chk-complete');
    return { workspaceId: fx.workspaceId, runId, itemId: 'vat_return_computed', idempotencyKey: 'chk-complete-1' };
  },
  checklist_item_skip: (fx) => {
    const runId = seedChecklistRun(fx, 'chk-skip');
    return { workspaceId: fx.workspaceId, runId, itemId: 'ech0217_exported', reason: 'Diese Periode wird im ePortal von Hand erfasst.', idempotencyKey: 'chk-skip-1' };
  },
  checklist_item_reopen: (fx) => {
    const runId = seedChecklistRun(fx, 'chk-reopen');
    fx.call('checklist_item_skip', { runId, itemId: 'abstimmung_reviewed', reason: 'Keine Abstimmung nötig.', idempotencyKey: 'chk-reopen-skip' });
    return { workspaceId: fx.workspaceId, runId, itemId: 'abstimmung_reviewed', idempotencyKey: 'chk-reopen-1' };
  },
  checklist_abandon: (fx) => {
    const runId = seedChecklistRun(fx, 'chk-abandon');
    return { workspaceId: fx.workspaceId, runId, reason: 'Falsche Periode gestartet.', idempotencyKey: 'chk-abandon-1' };
  },
  // G22 §13: a step of the company's own is planned over an open list, so the double call also has to leave ONE row there.
  checklist_step_save: (fx) => {
    seedChecklistRun(fx, 'chk-step-save');
    return { workspaceId: fx.workspaceId, templateId: 'month_close', title: 'Lagerliste ablegen', months: [6, 12], idempotencyKey: 'chk-step-save-1' };
  },
  checklist_step_remove: (fx) => {
    const { stepId } = seedOwnStep(fx, 'chk-step-remove');
    return { workspaceId: fx.workspaceId, stepId, idempotencyKey: 'chk-step-remove-1' };
  },
  checklist_note_save: (fx) => {
    const runId = seedChecklistRun(fx, 'chk-note');
    return { workspaceId: fx.workspaceId, runId, itemId: 'abstimmung_reviewed', text: 'Beleg der Bank kommt am 7.', idempotencyKey: 'chk-note-1' };
  },

  // --- A38, the MWST-Saldierung (D129 leg 2) -------------------------------------------------------
  // `vat_settlement_post` transfers a FILED quarter's 2200 balance to 2201 INSIDE the filing lock (the
  // A38 §4.6 carve-out), so the double call is doing its most valuable work: the same key must leave ONE
  // settlement entry and ONE row, and a period settled twice would double the ESTV liability. The seed
  // posts one tagged sale into 2026-Q2 (Cr 3200 100'000.00 UST81, Cr 2200 8'100.00) and files the
  // quarter through A07's own verb, never by writing a lock by hand.
  vat_settlement_post: (fx) => {
    seedSettledQuarter(fx, 'vsp', false);
    return { workspaceId: fx.workspaceId, period: '2026-Q2', idempotencyKey: 'vsp-1' };
  },
  // The same filed quarter: one more row of `vat_paid_mark`, nothing booked.
  vat_mark_paid: (fx) => {
    seedSettledQuarter(fx, 'vmp', false);
    return { workspaceId: fx.workspaceId, period: '2026-Q2', reason: 'Bezahlt über das Privatkonto', idempotencyKey: 'vmp-1' };
  },
  // One row of `vat_no_code_statement` for the supplier of the bank line a cost without a code is matched to, nothing booked.
  vat_no_code_state: (fx) => {
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vnc-vat' });
    const line = importedPartyLine(fx, 'vnc', 45000, 'DBIT');
    const bank = fx.deps.store.db.prepare('SELECT b.ledger_account_id AS account FROM bank_txn t JOIN bank_account b ON b.id = t.bank_account_id WHERE t.workspace_id = ? AND t.id = ?').get(fx.workspaceId, line.bankTxnId);
    const { entryId } = fx.call('post_entry', { date: '2026-07-03', description: 'Miete Lagerraum', source: 'manual', lines: [{ account: fx.accId('6000'), debit: 45000 }, { account: bank.account, credit: 45000 }], idempotencyKey: 'vnc-seed' });
    fx.call('book_bank_line', { bankTxnId: line.bankTxnId, target: { kind: 'existing_entry', entryId }, idempotencyKey: 'vnc-match' });
    return { workspaceId: fx.workspaceId, entryId, scope: 'supplier', reason: 'Privat vermietet, ohne MWST', idempotencyKey: 'vnc-1' };
  },
  vat_settlement_reverse: (fx) => {
    const settlementId = seedSettledQuarter(fx, 'vsr', true);
    return { workspaceId: fx.workspaceId, settlementId, idempotencyKey: 'vsr-1' };
  },

  // --- G11, the Eröffnungsprüfung ----------------------------------------------------------------
  // All three writes run over an `opening_balances` step minted through the real G09 verbs. The
  // declare scenario states an expectation; the check scenario runs the real trial-run check (its
  // inner idempotency on (stepId, against, inputHash) is what the double-call proves); the waive
  // scenario first declares a total for an account the empty step does not hold, which the check
  // widens into a FAILED control (a position missing from the import), the honest thing a waiver is
  // for.
  migration_declare_control_total: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mdc', 'opening_balances');
    return {
      workspaceId: fx.workspaceId,
      planId,
      stepId,
      kind: 'trial_balance_matches_source',
      scope: '1100',
      declaredMinor: 250000,
      idempotencyKey: 'mdc-1',
    };
  },

  migration_check_step: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mck', 'opening_balances');
    return { workspaceId: fx.workspaceId, planId, stepId, against: 'testmandant', idempotencyKey: 'mck-1' };
  },

  migration_waive_control: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mwc', 'opening_balances');
    fx.call('migration_declare_control_total', {
      planId,
      stepId,
      kind: 'trial_balance_matches_source',
      scope: '9999',
      declaredMinor: 5000,
      idempotencyKey: 'mwc-declare',
    });
    const checked = fx.call('migration_check_step', { planId, stepId, against: 'testmandant', idempotencyKey: 'mwc-check' });
    const failing = checked.controls.find((c) => c.status === 'failed');
    return {
      workspaceId: fx.workspaceId,
      controlId: failing.controlId,
      reason: 'Bewusst aus dem alten System übernommen; Beleg liegt beim Treuhänder.',
      idempotencyKey: 'mwc-1',
    };
  },

  // --- G13 GL archive ---------------------------------------------------------------------------
  // Both writes drive the REAL chain: the export uploaded as the E00 Beleg, discovered onto a plan,
  // the gl_history class scoped in, and the archive imported. The import is idempotent two ways
  // (the memoised key, and wholesale replacement landing the identical archive); the purge uses
  // 2012 dates so the OR 958f retention (end of fiscal year + 10) is expired against the pinned
  // 2026 clock, and carries the confirm and the recorded reason the verb requires.
  gl_archive_import: (fx) => {
    const { planId, stepId } = seedG13HistoryStep(fx, 'gai');
    return { workspaceId: fx.workspaceId, planId, stepId, idempotencyKey: 'gai-1' };
  },

  gl_archive_purge: (fx) => {
    const { planId, stepId } = seedG13HistoryStep(fx, 'gap');
    fx.call('gl_archive_import', { planId, stepId, idempotencyKey: 'gap-import' });
    return {
      workspaceId: fx.workspaceId,
      periodFrom: '2012-01',
      periodTo: '2012-12',
      reason: 'Aufbewahrungsfrist abgelaufen',
      confirmed: true,
      idempotencyKey: 'gap-1',
    };
  },

  // --- G12 Testmandant --------------------------------------------------------------------------
  // Every scenario drives the REAL verbs. Create provisions the trial workspace off a real plan and
  // is idempotent per plan; discard hard-deletes it and replays its key. `go_productive` sets up a
  // promotable Testmandant (a real company profile, a clean empty check, a unique UID) and passes the
  // engine-side type-to-confirm (the exact legal name), so the double-call promotes once and the
  // second call is the idempotent already-live no-op.
  migration_create_testmandant: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'mct-plan',
    }).planId;
    return { workspaceId: fx.workspaceId, planId, idempotencyKey: 'mct-1' };
  },

  go_productive: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'gop-plan',
    }).planId;
    const t = fx.call('migration_create_testmandant', { planId, idempotencyKey: 'gop-t' });
    // Configure the Testmandant's real company profile (legal form + a unique UID); vat_registered
    // stays 0, so no MWST number is required. Then read its legal name for the type-to-confirm.
    fx.call('update_company_profile', { workspaceId: t.workspaceId, legalForm: 'gmbh', uid: 'CHE-123.456.788' });
    const profile = fx.call('get_company_profile', { workspaceId: t.workspaceId });
    return { workspaceId: fx.workspaceId, planId, confirmedName: profile.profile.name, idempotencyKey: 'gop-1' };
  },

  discard_testmandant: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'dst-plan',
    }).planId;
    fx.call('migration_create_testmandant', { planId, idempotencyKey: 'dst-t' });
    return { workspaceId: fx.workspaceId, planId, confirmed: true, idempotencyKey: 'dst-1' };
  },

  // The orphan exit: a sandbox no plan links any more (the shape an env_copy of the sandbox alone
  // leaves), discarded by naming it. Its plan's link is cleared the way a sweep clears it.
  discard_orphan_testmandant: (fx) => {
    const planId = fx.call('migration_create_plan', {
      sourceSystem: 'csv',
      cutoverDate: '2020-01-01',
      localePack: 'ch',
      idempotencyKey: 'dot-plan',
    }).planId;
    const sandbox = fx.call('migration_create_testmandant', { planId, idempotencyKey: 'dot-t' }).workspaceId;
    fx.deps.store.db.prepare('UPDATE migration_plan SET testmandant_workspace_id = NULL WHERE id = ?').run(planId);
    return { workspaceId: sandbox, confirmed: true, idempotencyKey: 'dot-1' };
  },

  // --- E02, HR-lite (employees, absences, expense claims) --------------------------------------
  // Each drives the REAL verbs. The money-path pair is exercised with confirm:true so the double
  // call posts (approve) / pays (reimburse) ONCE and replays its memo the second time. The approve
  // and reimburse claims have a distinct `created_by` (seedSubmittedClaim) so the fixture actor can
  // approve without a self-approval refusal.
  hr_employee_upsert: (fx) => ({ workspaceId: fx.workspaceId, employee: { firstName: 'Alex', lastName: 'Muster', employmentPct: 80, startsOn: '2026-01-01' }, idempotencyKey: 'emp-1' }),
  hr_absence_record: (fx) => ({ workspaceId: fx.workspaceId, employeeId: seedEmployee(fx, 'ar', false), kind: 'vacation', fromDate: '2026-07-01', toDate: '2026-07-03', idempotencyKey: 'ar-1' }),
  hr_absence_cancel: (fx) => {
    const employeeId = seedEmployee(fx, 'ac', false);
    const absenceId = fx.call('hr_absence_record', { employeeId, kind: 'sick', fromDate: '2026-07-01', toDate: '2026-07-02', idempotencyKey: 'ac-ab' }).absenceId;
    return { workspaceId: fx.workspaceId, absenceId, idempotencyKey: 'ac-1' };
  },
  expense_claim_create: (fx) => ({ workspaceId: fx.workspaceId, employeeId: seedEmployee(fx, 'ecc', false), title: 'Reise Zürich', idempotencyKey: 'ecc-1' }),
  expense_line_upsert: (fx) => {
    const employeeId = seedEmployee(fx, 'elu', false);
    const claimId = fx.call('expense_claim_create', { employeeId, title: 'Reise', idempotencyKey: 'elu-c' }).claimId;
    return { workspaceId: fx.workspaceId, claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: 'elu-1' };
  },
  expense_claim_submit: (fx) => {
    const employeeId = seedEmployee(fx, 'ecs', false);
    const claimId = fx.call('expense_claim_create', { employeeId, title: 'Reise', idempotencyKey: 'ecs-c' }).claimId;
    fx.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: 'ecs-l' });
    return { workspaceId: fx.workspaceId, claimId, idempotencyKey: 'ecs-1' };
  },
  // D240 (e7): a person approves, never the agent seat, so these scenarios run as the Studio person.
  expense_claim_approve: (fx) => {
    const { claimId } = seedSubmittedClaim(fx, 'eca');
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, claimId, confirm: true, idempotencyKey: 'eca-1' };
  },
  expense_claim_cancel: (fx) => {
    const employeeId = seedEmployee(fx, 'ecx', false);
    const claimId = fx.call('expense_claim_create', { employeeId, title: 'Doppelt', idempotencyKey: 'ecx-c' }).claimId;
    return { workspaceId: fx.workspaceId, claimId, idempotencyKey: 'ecx-1' };
  },
  expense_line_delete: (fx) => {
    const employeeId = seedEmployee(fx, 'eld', false);
    const claimId = fx.call('expense_claim_create', { employeeId, title: 'Reise', idempotencyKey: 'eld-c' }).claimId;
    const lineId = fx.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: 'eld-l' }).lineId;
    return { workspaceId: fx.workspaceId, claimId, lineId, idempotencyKey: 'eld-1' };
  },
  expense_line_split: (fx) => {
    const employeeId = seedEmployee(fx, 'els', false);
    const claimId = fx.call('expense_claim_create', { employeeId, title: 'Hotel', idempotencyKey: 'els-c' }).claimId;
    const lineId = fx.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: 'els-l' }).lineId;
    return { workspaceId: fx.workspaceId, claimId, lineId, splitAmountMinor: 1500, category: 'meals', idempotencyKey: 'els-1' };
  },
  expense_claim_duplicate: (fx) => ({ workspaceId: fx.workspaceId, claimId: seedSubmittedClaim(fx, 'ecd').claimId, idempotencyKey: 'ecd-1' }),
  expense_category_upsert: (fx) => ({ workspaceId: fx.workspaceId, category: { id: 'parking', label: 'Parkieren', accountNumber: '6200' }, idempotencyKey: 'ecu-1' }),
  expense_claim_return: (fx) => ({ workspaceId: fx.workspaceId, claimId: seedSubmittedClaim(fx, 'ecn').claimId, reason: 'Quittung fehlt', idempotencyKey: 'ecn-1' }),
  expense_claim_reject: (fx) => ({ workspaceId: fx.workspaceId, claimId: seedSubmittedClaim(fx, 'ecj').claimId, reason: 'Beleg fehlt', idempotencyKey: 'ecj-1' }),
  expense_claim_reimburse: (fx) => {
    const { claimId } = seedSubmittedClaim(fx, 'ecr');
    fx.deps.actor = 'studio';
    fx.call('expense_claim_approve', { claimId, confirm: true, idempotencyKey: 'ecr-ap' });
    return { workspaceId: fx.workspaceId, claimId, bankAccountId: fx.accId('1020'), confirm: true, idempotencyKey: 'ecr-1' };
  },
  // D240: the archive, the end of an open absence, an advance (behind spesen.advances) and the bulk approve
  // (behind spesen.bulk_approve), each double-called on ROWS like its siblings. The person runs the money ones.
  // Q04 L5 slice A: the answer to a change of dates that did not say what it means.
  hr_employments_set: (fx) => {
    const employeeId = seedEmployee(fx, 'hes', false);
    fx.call('hr_employee_upsert', { employee: { id: employeeId, startsOn: '2026-04-01' }, idempotencyKey: 'hes-move' });
    return { workspaceId: fx.workspaceId, employeeId, employments: [{ startsOn: '2026-04-01', endsOn: null }], changes: ['2026-01-01'], entriesSeen: 2, idempotencyKey: 'hes-1' };
  },
  hr_employee_archive: (fx) => ({ workspaceId: fx.workspaceId, employeeId: seedEmployee(fx, 'hea', false), idempotencyKey: 'hea-1' }),
  hr_absence_end: (fx) => {
    const employeeId = seedEmployee(fx, 'hae', false);
    const absenceId = fx.call('hr_absence_record', { employeeId, kind: 'sick', fromDate: '2026-07-01', idempotencyKey: 'hae-ab' }).absenceId;
    return { workspaceId: fx.workspaceId, absenceId, toDate: '2026-07-20', idempotencyKey: 'hae-1' };
  },
  expense_advance_pay: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'spesen.advances', value: 'on', idempotencyKey: 'eap-set' });
    const employeeId = seedEmployee(fx, 'eap');
    return { workspaceId: fx.workspaceId, employeeId, amountMinor: 20000, bankAccountId: fx.accId('1020'), confirm: true, idempotencyKey: 'eap-1' };
  },
  // US-E02.14: a private part on the company card leaves a debt; the money paid in is booked once.
  expense_debt_settle: (fx) => {
    fx.deps.actor = 'studio';
    for (const [key, value] of [['spesen.card_paid_by', 'on'], ['spesen.card_account', '1020']]) fx.call('settings_set', { key, value, idempotencyKey: `eds-${key}` });
    const employeeId = seedEmployee(fx, 'eds');
    const { claimId } = fx.call('expense_claim_create', { employeeId, title: 'Hotel Bern', idempotencyKey: 'eds-c' });
    fx.call('expense_line_upsert', { claimId, line: { expenseDate: '2026-07-10', category: 'lodging', description: 'Minibar', amountMinor: 1500, currency: 'CHF', paidBy: 'company', private: true }, idempotencyKey: 'eds-l' });
    fx.call('expense_claim_submit', { claimId, idempotencyKey: 'eds-s' });
    fx.deps.store.db.prepare("UPDATE expense_claim SET created_by = 'claimant', claimant_actor = 'claimant' WHERE workspace_id = ? AND id = ?").run(fx.workspaceId, claimId);
    fx.call('expense_claim_approve', { claimId, confirm: true, idempotencyKey: 'eds-a' });
    return { workspaceId: fx.workspaceId, claimId, way: 'paid_in', bankAccountId: fx.accId('1020'), amountMinor: 1500, confirm: true, idempotencyKey: 'eds-1' };
  },
  expense_claim_approve_many: (fx) => {
    const { claimId } = seedSubmittedClaim(fx, 'eam');
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'spesen.bulk_approve', value: 'on', idempotencyKey: 'eam-set' });
    return { workspaceId: fx.workspaceId, claimIds: [claimId], confirm: true, idempotencyKey: 'eam-1' };
  },
  // D168: the double call proves the reverse on ROWS: one mirror, one status move, the memo replayed.
  expense_claim_reverse: (fx) => {
    const { claimId } = seedSubmittedClaim(fx, 'ecv');
    fx.deps.actor = 'studio';
    fx.call('expense_claim_approve', { claimId, confirm: true, idempotencyKey: 'ecv-ap' });
    return { workspaceId: fx.workspaceId, claimId, reason: 'Doppelt erfasst', idempotencyKey: 'ecv-1' };
  },

  // --- E04 local mail store ----------------------------------------------------------------------
  // Each scenario builds a REAL on-disk Thunderbird Maildir in a temp directory (the fixtures the
  // mail suites share), so the gate's double-call exercises the actual adapter walk and the actual
  // Drafts write, not a stub. The double-call is exactly the §H-IDEMPOTENT claim that matters most
  // here: `mail_draft_write` twice under one key must land ONE message in the Drafts folder.
  mail_connect: (fx) => {
    const root = seedMailStore('mcn');
    return { workspaceId: fx.workspaceId, adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'mcn-1' };
  },
  mail_reindex: (fx) => {
    const root = seedMailStore('mri');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'mri-c' });
    return { workspaceId: fx.workspaceId, accountId: account.accountId, idempotencyKey: 'mri-1' };
  },
  mail_draft_write: (fx) => {
    const root = seedMailStore('mdw');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'mdw-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'mdw-r' });
    const threads = fx.call('mail_threads_list', { bucket: 'needs_reply' });
    return { workspaceId: fx.workspaceId, threadId: threads.items[0].id, body: 'Gerne, das passt.', idempotencyKey: 'mdw-1' };
  },

  // --- E05 voice profile + OP6 local runtime ----------------------------------------------------
  // Both writes run over the REAL seams: a registered stub adapter (deterministic embeddings, the
  // spec's own §8 test design; the registry is process state, so registering it is not a database
  // write) and a real on-disk Maildir carrying the 20-message corpus floor plus one. The
  // double-call is the claim that matters here: `voice_build` twice under one key must land ONE
  // profile and ONE set of exemplar rows, embeddings bit-identical.
  runtime_select: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    return { workspaceId: fx.workspaceId, modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'rsel-1' };
  },
  voice_build: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = seedVoiceMailStore('vb');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'vb-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'vb-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'vb-sel' });
    return { workspaceId: fx.workspaceId, accountId: account.accountId, idempotencyKey: 'vb-1' };
  },

  // --- E06 ledger-grounded drafts ----------------------------------------------------------------
  // The full local loop over REAL seams: a registered stub adapter, an on-disk Maildir with a
  // needs-reply inbound thread, a built voice profile. The double-call is exactly the harm the
  // spec names (US-E06.1 Boundary): one key must land ONE draft_run row and ONE message in the
  // Drafts folder, because a duplicated draft to a therapy client is a real harm. The scenario
  // sender resolves to NO contact, so the run is UNGROUNDED by construction (the consent gate's
  // own suites live in test/drafting/).
  draft_generate: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = seedVoiceMailStore('dg');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'dg-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'dg-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'dg-sel' });
    fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'dg-b' });
    const threads = fx.call('mail_threads_list', { bucket: 'needs_reply' });
    return { workspaceId: fx.workspaceId, threadId: threads.items[0].id, idempotencyKey: 'dg-1' };
  },
  draft_regenerate: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = seedVoiceMailStore('dr');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'dr-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'dr-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'dr-sel' });
    fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'dr-b' });
    const threads = fx.call('mail_threads_list', { bucket: 'needs_reply' });
    const generated = fx.call('draft_generate', { threadId: threads.items[0].id, idempotencyKey: 'dr-g' });
    return { workspaceId: fx.workspaceId, draftRunId: generated.draftRunId, hint: 'kürzer', idempotencyKey: 'dr-1' };
  },

  // --- H00, fixed-asset categories (plain master data, no money path) --------------------------
  // The KMU seed carries 1500 (asset), 1510 (asset, used here as the accumulated-depreciation contra
  // account, which the verb admits as an asset-or-liability contra) and 6800 (expense).
  asset_category_create: (fx) => ({
    workspaceId: fx.workspaceId,
    code: 'MACH',
    name: 'Maschinen & Anlagen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 60,
    residualValuePct: 1000,
    glAssetAccountId: fx.accId('1500'),
    glAccumDeprAccountId: fx.accId('1510'),
    glDeprExpenseAccountId: fx.accId('6800'),
    idempotencyKey: 'acc-1',
  }),

  asset_category_update: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'IT',
      name: 'Informatik',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 36,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'acu-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      categoryId: cat.category.id,
      patch: { residualValuePct: 500 },
      idempotencyKey: 'acu-1',
    };
  },

  asset_category_archive: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'OLD',
      name: 'Auslaufend',
      depreciationMethod: 'none',
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'aca-seed',
    });
    return { workspaceId: fx.workspaceId, categoryId: cat.category.id, idempotencyKey: 'aca-1' };
  },

  // --- H01, the Asset Master (master data, posts nothing) --------------------------------------
  // Every asset is created FROM a category, so each write scenario seeds its own category first, the
  // asset_category_update/archive shape. A fresh category code per scenario keeps the twice-called
  // conformance run from tripping duplicate_code across the shared workspace.
  asset_create: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-A',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-c-cat',
    });
    return {
      workspaceId: fx.workspaceId,
      categoryId: cat.category.id,
      name: 'CNC Fräsmaschine',
      acquisitionDate: '2026-03-15',
      acquisitionCostRappen: 12500000,
      idempotencyKey: 'as-c-1',
    };
  },

  asset_update: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-U',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-u-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Servergestell',
      acquisitionDate: '2026-01-10',
      acquisitionCostRappen: 800000,
      idempotencyKey: 'as-u-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      assetId: asset.asset.id,
      patch: { notes: 'Standort Serverraum' },
      idempotencyKey: 'as-u-1',
    };
  },

  asset_archive: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-X',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-x-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Alter Drucker',
      acquisitionDate: '2020-06-01',
      acquisitionCostRappen: 120000,
      idempotencyKey: 'as-x-seed',
    });
    return { workspaceId: fx.workspaceId, assetId: asset.asset.id, idempotencyKey: 'as-x-1' };
  },

  // --- H02, Asset Acquisition (MONEY PATH: the capitalisation posts a balanced A02 journal) ------
  // Each write seeds its own category + draft asset, then acquires. The gate calls the verb TWICE
  // with the identical input and compares the whole database row by row, so this is where §H-IDEMPOTENT
  // is proven ON ROWS for the acquisition: a replay must post no second journal entry and write no
  // second asset_transaction. The credit account is the bank (1020, an asset), the ordinary "paid from
  // the bank" acquisition; the asset GL account is inherited from the category (1500).
  asset_acquire: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-ACQ',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-acq-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'CNC Fräsmaschine',
      acquisitionDate: '2026-03-15',
      acquisitionCostRappen: 12500000,
      idempotencyKey: 'as-acq-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      assetId: asset.asset.id,
      date: '2026-03-15',
      acquisitionCostRappen: 12500000,
      creditAccountId: fx.accId('1020'),
      idempotencyKey: 'as-acq-1',
    };
  },

  asset_add_capitalisation: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-CAP',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-cap-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Servergestell',
      acquisitionDate: '2026-01-10',
      acquisitionCostRappen: 800000,
      idempotencyKey: 'as-cap-seed',
    });
    fx.call('asset_acquire', {
      assetId: asset.asset.id,
      date: '2026-01-10',
      acquisitionCostRappen: 800000,
      creditAccountId: fx.accId('1020'),
      idempotencyKey: 'as-cap-acq',
    });
    return {
      workspaceId: fx.workspaceId,
      assetId: asset.asset.id,
      date: '2026-02-01',
      amountRappen: 150000,
      creditAccountId: fx.accId('1020'),
      idempotencyKey: 'as-cap-1',
    };
  },

  // --- H07, Asset Ledger & Reconciliation (MONEY PATH: opening balance posts a balanced A02 entry) ---
  // asset_opening_balance seeds a DRAFT asset's historical cost + accumulated depreciation as one balanced
  // opening journal (Dr cost 1500, Cr accum 1510, Cr equity 2979 for the NBV) plus one append-only
  // type=opening sub-ledger row. The gate's double call proves §H-IDEMPOTENT on ROWS: a replay returns the
  // original objects, posts no second journal and appends no second transaction. The asset is left in
  // draft by asset_create so the opening (not a second acquisition) is the one financial event it carries.
  asset_opening_balance: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-OPEN',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-open-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Bestandsmaschine (Migration)',
      acquisitionDate: '2026-01-01',
      acquisitionCostRappen: 4000000,
      idempotencyKey: 'as-open-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      assetId: asset.asset.id,
      date: '2026-01-01',
      costRappen: 4000000,
      accumulatedDeprRappen: 1500000,
      offsetAccountId: fx.accId('2979'),
      idempotencyKey: 'as-open-1',
    };
  },
  // D241 an-io-import (MONEY PATH): a committed import of two synthetic rows creates two assets and posts
  // two balanced opening journals through asset_opening_balance. The gate's double call proves
  // §H-IDEMPOTENT on ROWS: the replay answers the first result, posts no third journal, adds no asset.
  asset_import: (fx) => {
    fx.call('asset_category_create', {
      code: 'IMPORT',
      name: 'Übernommene Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-imp-cat',
    });
    return {
      workspaceId: fx.workspaceId,
      rows: [
        { number: 'ALT-1', name: 'Drehbank', categoryCode: 'IMPORT', acquisitionDate: '2021-03-01', costRappen: 4_800_000, accumulatedDeprRappen: 2_400_000 },
        { number: 'ALT-2', name: 'Bohrwerk', categoryCode: 'IMPORT', acquisitionDate: '2022-05-01', costRappen: 1_200_000, accumulatedDeprRappen: 300_000 },
      ],
      cutoverDate: '2026-01-01',
      offsetAccountId: fx.accId('2979'),
      commit: true,
      idempotencyKey: 'as-imp-1',
    };
  },

  // --- D241, area 11 Anlagen (MONEY PATH) ---------------------------------------------------------
  // A bill line booked onto 1500 becomes an asset WITHOUT a second entry: the gate's double call proves
  // §H-IDEMPOTENT on ROWS (one asset, one adopted acquisition row, no journal posted by the verb).
  asset_capitalise_from_bill: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-BILL',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-bill-cat',
    });
    const bill = fx.call('create_vendor_bill', { ...vendorBillInput(fx, 'asb'), expenseAccountId: fx.accId('1500') });
    fx.call('post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'asb-post' });
    return { workspaceId: fx.workspaceId, billId: bill.vendorBillId, categoryId: cat.category.id, name: 'Fräse aus Rechnung', idempotencyKey: 'as-bill-1' };
  },
  // Off by default (assets.draft_from_bill): the one audited case passes override. Posts nothing.
  asset_drafts_from_bills: (fx) => ({ workspaceId: fx.workspaceId, override: true, idempotencyKey: 'as-drafts-1' }),
  // An extra depreciation (stille Reserven) on an acquired asset: one balanced entry, one row, replayed once.
  asset_extra_depreciation: (fx) => {
    const id = acquiredAsset(fx, 'xd');
    return { workspaceId: fx.workspaceId, assetId: id, date: '2026-03-31', amountRappen: 100000, kind: 'extra', reason: 'Stille Reserven', override: true, idempotencyKey: 'as-xd-1' };
  },
  // D241 an-stamm-split: off by default, the one audited case passes override; one entry, two rows, replayed once.
  asset_split: (fx) => {
    const id = acquiredAsset(fx, 'spl');
    return { workspaceId: fx.workspaceId, assetId: id, date: '2026-03-31', costRappen: 360000, reason: 'Teilverkauf vorbereitet', override: true, idempotencyKey: 'as-spl-1' };
  },
  // D241 an-ch-private-use: a flagged van, the setting on; the post books one entry, a replay none.
  asset_private_share_post: (fx) => {
    privateShareVan(fx, 'psp');
    return { workspaceId: fx.workspaceId, period: '2026-04', idempotencyKey: 'as-psp-1' };
  },
  asset_private_share_reverse: (fx) => {
    privateShareVan(fx, 'psr');
    const posted = fx.call('asset_private_share_post', { period: '2026-05', idempotencyKey: 'as-psr-post' });
    return { workspaceId: fx.workspaceId, postId: posted.post.id, reason: 'Falscher Satz', idempotencyKey: 'as-psr-1' };
  },
  // US-H02.13 and .14: a refund after a depreciated month in a company that corrects at once (a person settled that): the
  // refund and the correction, each replayed once.
  asset_reduce_cost: (fx) => {
    const id = acquiredAsset(fx, 'rc');
    const draft = fx.call('asset_depreciation_run_create', { period: '2026-02', assetIds: [id], idempotencyKey: 'as-rc-draft' });
    fx.call('asset_depreciation_run_post', { runId: draft.run.id, idempotencyKey: 'as-rc-post' });
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'assets.refund_depreciation', value: 'at_once', idempotencyKey: 'as-rc-set' });
    return { workspaceId: fx.workspaceId, assetId: id, date: '2026-03-31', amountRappen: 100000, debitAccountId: fx.accId('1020'), idempotencyKey: 'as-rc-1' };
  },
  // anlagen-4: two cost centres, 60 and 40 from a day on; books nothing, one set of two rows, replayed once.
  asset_cost_center_shares_set: (fx) => {
    const id = acquiredAsset(fx, 'ccs');
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'assets.cost_center_shares', value: true, idempotencyKey: 'as-ccs-set' });
    const a = fx.call('create_cost_center', { code: 'CCS1', name: 'Werkstatt', idempotencyKey: 'as-ccs-a' });
    const b = fx.call('create_cost_center', { code: 'CCS2', name: 'Montage', idempotencyKey: 'as-ccs-b' });
    return { workspaceId: fx.workspaceId, assetId: id, validFrom: '2026-03-01', shares: [{ costCenterId: a.costCenterId, percent: 60 }, { costCenterId: b.costCenterId, percent: 40 }], idempotencyKey: 'as-ccs-1' };
  },
  // anlagen-5: one planned van; books nothing, one row, replayed once.
  asset_plan_set: (fx) => {
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'assets.planned_purchases', value: true, idempotencyKey: 'as-pl-set' });
    const { category } = fx.call('asset_category_create', { code: 'PLAN', name: 'Fahrzeuge', depreciationMethod: 'straight_line', usefulLifeMonths: 60, glAssetAccountId: fx.accId('1530'), glAccumDeprAccountId: fx.accId('1539'), glDeprExpenseAccountId: fx.accId('6800'), idempotencyKey: 'as-pl-cat' });
    return { workspaceId: fx.workspaceId, name: 'Neuer Lieferwagen', categoryId: category.id, plannedOn: '2099-06-01', costRappen: 4500000, idempotencyKey: 'as-pl-1' };
  },
  asset_method_change: (fx) => {
    const id = acquiredAsset(fx, 'mc');
    return { workspaceId: fx.workspaceId, assetId: id, effectivePeriod: '2026-02', usefulLifeMonths: 72, reason: 'Länger genutzt', override: true, idempotencyKey: 'as-mc-1' };
  },

  // --- H05, Asset Transfer & Location (NON-POSTING) --------------------------------------------
  // A transfer and a location write both post NOTHING, so the gate's double call proves §H-IDEMPOTENT
  // on ROWS here: a replay writes no second location, no second transfer history row, and re-updates
  // nothing. A fresh location code per scenario keeps the twice-called run from tripping duplicate_code
  // across the shared workspace.
  asset_location_create: (fx) => ({
    workspaceId: fx.workspaceId,
    code: 'ZH-HQ-3F',
    name: 'Zürich HQ, 3. Stock',
    idempotencyKey: 'as-loc-c-1',
  }),

  asset_location_update: (fx) => {
    const loc = fx.call('asset_location_create', {
      code: 'ZH-HQ-U',
      name: 'Zürich HQ',
      idempotencyKey: 'as-loc-u-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      locationId: loc.location.id,
      patch: { name: 'Zürich Hauptsitz' },
      idempotencyKey: 'as-loc-u-1',
    };
  },

  asset_location_archive: (fx) => {
    const loc = fx.call('asset_location_create', {
      code: 'ZH-HQ-X',
      name: 'Alter Standort',
      idempotencyKey: 'as-loc-x-seed',
    });
    return { workspaceId: fx.workspaceId, locationId: loc.location.id, idempotencyKey: 'as-loc-x-1' };
  },

  // Seed a category + a draft asset + a target location, then transfer. The asset stays draft (a
  // transfer never posts, so it never moves the asset out of draft), which is exactly what proves the
  // non-posting contract: the double call must leave the journal untouched and write no second row.
  asset_transfer: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-TRF',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-trf-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Gabelstapler',
      acquisitionDate: '2026-04-01',
      acquisitionCostRappen: 3200000,
      idempotencyKey: 'as-trf-seed',
    });
    const loc = fx.call('asset_location_create', {
      code: 'ZH-PLANT-B',
      name: 'Werk B',
      idempotencyKey: 'as-trf-loc',
    });
    return {
      workspaceId: fx.workspaceId,
      assetIds: [asset.asset.id],
      toLocationId: loc.location.id,
      effectiveDate: '2026-07-15',
      reason: 'Produktionsverlagerung',
      idempotencyKey: 'as-trf-1',
    };
  },

  // --- H04, Depreciation Run & Posting (MONEY PATH: the post books a balanced A02 journal) --------
  // Each write seeds a category + an ACQUIRED (active) asset so the H03 engine returns amount > 0 for
  // the run period. The gate calls the verb TWICE with the identical input and compares the whole
  // database row by row, so this is where §H-IDEMPOTENT is proven ON ROWS for the run: a replay posts
  // no second journal, writes no second asset_transaction and re-figures no asset. Straight-line over
  // 12 months on CHF 12'000.00 gives CHF 1'000.00 a month, comfortably above residual (0%).
  //
  // A helper that returns an ACTIVE asset ready to depreciate for period 2026-02.
  asset_depreciation_run_create: (fx) => {
    const assetId = depreciableAssetSeed(fx, 'run-c');
    // The values of the period go to the run and are stored on its line: 14 days, charged by days for this run.
    return { workspaceId: fx.workspaceId, period: '2026-01', assetIds: [assetId], proRata: 'actual_days', daysByAsset: { [assetId]: 14 }, idempotencyKey: 'run-c-1' };
  },

  // assets-3 (US-H04.19): one row per period, replaced as a whole; the double call leaves one row, not two.
  asset_depreciation_run_input_save: (fx) => ({
    workspaceId: fx.workspaceId,
    period: '2026-02',
    description: 'Abschreibung Februar',
    postingGranularity: 'summarised',
    idempotencyKey: 'run-in-1',
  }),

  asset_depreciation_run_post: (fx) => {
    depreciableAssetSeed(fx, 'run-p');
    const draft = fx.call('asset_depreciation_run_create', { period: '2026-02', idempotencyKey: 'run-p-draft' });
    return { workspaceId: fx.workspaceId, runId: draft.run.id, idempotencyKey: 'run-p-1' };
  },

  asset_depreciation_run_reverse: (fx) => {
    depreciableAssetSeed(fx, 'run-r');
    const draft = fx.call('asset_depreciation_run_create', { period: '2026-02', idempotencyKey: 'run-r-draft' });
    fx.call('asset_depreciation_run_post', { runId: draft.run.id, idempotencyKey: 'run-r-post' });
    return { workspaceId: fx.workspaceId, runId: draft.run.id, reason: 'Falscher Satz', idempotencyKey: 'run-r-1' };
  },
  // D241 an-run-auto: under assets.auto_run the last ended month (2026-06 at the pinned clock) is drafted
  // through asset_depreciation_run_create and nothing is posted; the double call proves one draft, not two.
  asset_depreciation_run_prepare: (fx) => {
    depreciableAssetSeed(fx, 'run-prep');
    fx.call('settings_set', { key: 'assets.auto_run', value: true, reason: 'Lauf vorbereiten', idempotencyKey: 'run-prep-on' });
    return { workspaceId: fx.workspaceId, idempotencyKey: 'run-prep-1' };
  },

  // --- H06, Asset Disposal (MONEY PATH: the terminal disposal journal) --------------------------
  // Seed an ACTIVE asset (cost 1'200'000, accumulated 0, NBV 1'200'000), then dispose it against an
  // invoice of net 100'000: a book loss of 1'100'000. The gate calls the verb TWICE with identical input and compares
  // the whole database row by row, so this is where §H-IDEMPOTENT is proven ON ROWS for the disposal:
  // a replay posts no second journal, appends no second asset_transaction and re-flips no status.
  // D192: the proceeds are the linked invoice's sale line (net 1'000.00 on 3200 at UST81), so the default
  // assets.proceeds_booking clear_via_document DERIVES them: the call names no proceeds at all, the entry
  // debits 3200 by the booked CHF, and the double call proves the link and the clearing are stored once
  // (one row, one entry, one proceeds_cleared audit) and never re-derived on replay. Until D192 this
  // linked a payment with proceeds on the bank: the N2 double count, now refused proceeds_needs_invoice.
  asset_dispose: (fx) => {
    const assetId = depreciableAssetSeed(fx, 'disp');
    const invoice = issuedInvoice(fx, 'disp-inv');
    return {
      proceedsInvoiceId: invoice.id,
      workspaceId: fx.workspaceId,
      assetId,
      disposalDate: '2026-07-16',
      gainLossAccountId: fx.accId('6900'),
      reason: 'Verkauf an Dritte',
      idempotencyKey: 'disp-1',
    };
  },

  // --- D170, the register's undo verb (MONEY PATH: the owned A02 mirror + a compensating row) ------
  // Dispose an active asset, then take the disposal back: the hardest of the four events (the asset
  // returns from its terminal status). The double call proves the reverse on ROWS: one mirror, one
  // compensating row, one status move, the memo replayed.
  asset_transaction_reverse: (fx) => {
    const assetId = depreciableAssetSeed(fx, 'atr');
    const disposed = fx.call('asset_dispose', {
      assetId,
      disposalDate: '2026-07-15',
      proceedsRappen: 1_000_000,
      proceedsAccountId: fx.accId('1020'),
      gainLossAccountId: fx.accId('6900'),
      idempotencyKey: 'atr-disp',
    });
    return { workspaceId: fx.workspaceId, assetId, transactionId: disposed.transaction.id, reason: 'Verkauf geplatzt', idempotencyKey: 'atr-1' };
  },

  // --- H08, Simple Maintenance Log (NON-POSTING) ------------------------------------------------
  // Each write seeds a category + a draft asset (a maintenance log needs no acquisition), then logs.
  // The log posts NOTHING, so the gate's double call proves §H-IDEMPOTENT on ROWS: a replay writes no
  // second log, no second cancel, and re-updates nothing.
  asset_maintenance_log_create: (fx) => {
    const assetId = maintenanceAssetSeed(fx, 'mlog-c');
    return {
      workspaceId: fx.workspaceId,
      assetId,
      logDate: '2026-08-10',
      maintenanceType: 'corrective',
      title: 'Hydraulikpumpen-Dichtung ersetzt',
      costRappen: 45_000,
      idempotencyKey: 'mlog-c-1',
    };
  },
  asset_maintenance_log_update: (fx) => {
    const assetId = maintenanceAssetSeed(fx, 'mlog-u');
    const log = fx.call('asset_maintenance_log_create', {
      assetId,
      logDate: '2026-08-10',
      maintenanceType: 'inspection',
      title: 'Jahresinspektion',
      idempotencyKey: 'mlog-u-seed',
    });
    return {
      workspaceId: fx.workspaceId,
      id: log.log.id,
      patch: { title: 'Jahresinspektion (korrigiert)', costRappen: 12_000 },
      idempotencyKey: 'mlog-u-1',
    };
  },
  asset_maintenance_log_cancel: (fx) => {
    const assetId = maintenanceAssetSeed(fx, 'mlog-x');
    const log = fx.call('asset_maintenance_log_create', {
      assetId,
      logDate: '2026-08-10',
      maintenanceType: 'other',
      title: 'Falscherfassung',
      idempotencyKey: 'mlog-x-seed',
    });
    return { workspaceId: fx.workspaceId, id: log.log.id, reason: 'Doppelt erfasst', idempotencyKey: 'mlog-x-1' };
  },

  // --- I00, requisitions (internal-demand document, no money path) ------------------------------
  // Each write seeds its own world through I00's (and A09/C00's) own verbs. A requisition posts
  // nothing, so the gate's double call proves §H-IDEMPOTENT on ROWS: a re-submit writes no second
  // event, a re-convert mints no second PO. `requisitionSeed` returns an APPROVED requisition whose
  // sole line carries a preferred supplier, so convert/close can resolve a PO with no override.
  requisition_upsert: (fx) => ({
    workspaceId: fx.workspaceId,
    neededBy: '2026-09-01',
    urgency: 'normal',
    description: 'Werkstattbedarf',
    lines: [{ description: 'Schmiermittel', qtyMilli: 2000, estimatedUnitCostRappen: 5000 }],
    idempotencyKey: 'rq-1',
  }),

  requisition_submit: (fx) => {
    const r = fx.call('requisition_upsert', {
      neededBy: '2026-09-01',
      urgency: 'normal',
      lines: [{ description: 'X', qtyMilli: 1000, estimatedUnitCostRappen: 100 }],
      idempotencyKey: 'rqs-up',
    });
    return { workspaceId: fx.workspaceId, requisitionId: r.requisition.id, idempotencyKey: 'rqs-1' };
  },

  requisition_approve: (fx) => {
    const id = requisitionSeed(fx, 'rqa').id;
    // D161.2: the agent seat raised it, and a governed seat never approves its own requisition, so the
    // approver is a person (the set_agent_dial precedent: the scenario runs its fixture as studio).
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, requisitionId: id, comment: 'ok', idempotencyKey: 'rqa-app' };
  },

  requisition_reject: (fx) => {
    const r = fx.call('requisition_upsert', {
      neededBy: '2026-09-01',
      urgency: 'normal',
      lines: [{ description: 'X', qtyMilli: 1000, estimatedUnitCostRappen: 100 }],
      idempotencyKey: 'rqrj-up',
    });
    fx.call('requisition_submit', { requisitionId: r.requisition.id, idempotencyKey: 'rqrj-sub' });
    return { workspaceId: fx.workspaceId, requisitionId: r.requisition.id, reason: 'over budget', idempotencyKey: 'rqrj-1' };
  },

  requisition_return: (fx) => {
    const r = fx.call('requisition_upsert', {
      neededBy: '2026-09-01',
      urgency: 'normal',
      lines: [{ description: 'X', qtyMilli: 1000, estimatedUnitCostRappen: 100 }],
      idempotencyKey: 'rqrt-up',
    });
    fx.call('requisition_submit', { requisitionId: r.requisition.id, idempotencyKey: 'rqrt-sub' });
    return { workspaceId: fx.workspaceId, requisitionId: r.requisition.id, reason: 'add a supplier', idempotencyKey: 'rqrt-1' };
  },

  requisition_convert_to_po: (fx) => {
    const seeded = requisitionSeed(fx, 'rqc');
    approveRequisitionAsPerson(fx, seeded.id, 'rqc-app');
    const detail = fx.call('requisition_get', { requisitionId: seeded.id }).requisition;
    return {
      workspaceId: fx.workspaceId,
      requisitionId: seeded.id,
      lines: [{ lineId: detail.lines[0].id, qtyMilli: detail.lines[0].qtyMilli }],
      idempotencyKey: 'rqc-1',
    };
  },

  requisition_cancel: (fx) => {
    const r = fx.call('requisition_upsert', {
      neededBy: '2026-09-01',
      urgency: 'normal',
      lines: [{ description: 'X', qtyMilli: 1000, estimatedUnitCostRappen: 100 }],
      idempotencyKey: 'rqcn-up',
    });
    return { workspaceId: fx.workspaceId, requisitionId: r.requisition.id, idempotencyKey: 'rqcn-1' };
  },

  requisition_close: (fx) => {
    const seeded = requisitionSeed(fx, 'rqcl');
    approveRequisitionAsPerson(fx, seeded.id, 'rqcl-app');
    const detail = fx.call('requisition_get', { requisitionId: seeded.id }).requisition;
    fx.call('requisition_convert_to_po', {
      requisitionId: seeded.id,
      lines: [{ lineId: detail.lines[0].id, qtyMilli: detail.lines[0].qtyMilli }],
      idempotencyKey: 'rqcl-conv',
    });
    return { workspaceId: fx.workspaceId, requisitionId: seeded.id, idempotencyKey: 'rqcl-1' };
  },
  // --- D236 Einkauf (REQ): reorder and requests for quotation (D02 drafts, no money path) --------------
  // Each seeds a stock item below its reorder point with a supplier price (`reorderSeed`), or a draft PO with
  // a second supplier and purchasing.alternatives on (`rfqSeed`). The gate's double call proves no second
  // draft, alternative or cancellation is minted.
  po_draft_from_candidates: (fx) => {
    const s = reorderSeed(fx, 'pdc');
    return { workspaceId: fx.workspaceId, supplierContactId: s.vendor, idempotencyKey: 'pdc-1' };
  },
  reorder_policy_set: (fx) => {
    const s = reorderSeed(fx, 'rps');
    return { workspaceId: fx.workspaceId, itemId: s.item, maxQty: 30, orderMultiple: 6, idempotencyKey: 'rps-1' };
  },
  procurement_run_due: (fx) => {
    reorderSeed(fx, 'prd');
    einkaufSetting(fx, 'purchasing.reorder_auto', 'draft', 'prd-set');
    return { workspaceId: fx.workspaceId };
  },
  po_alternative_create: (fx) => {
    const s = rfqSeed(fx, 'pac');
    return { workspaceId: fx.workspaceId, poId: s.poId, supplierContactId: s.other, idempotencyKey: 'pac-1' };
  },
  po_alternative_choose: (fx) => {
    const s = rfqSeed(fx, 'pch');
    fx.call('po_alternative_create', { poId: s.poId, supplierContactId: s.other, idempotencyKey: 'pch-alt' });
    return { workspaceId: fx.workspaceId, poId: s.poId, idempotencyKey: 'pch-1' };
  },
  // --- J00, warehouses & locations (Wave 13, inventory root, plain master data, no money path) ---
  warehouse_create: (fx) => ({
    workspaceId: fx.workspaceId,
    code: 'ZH-MAIN',
    name: 'Zürich Main Warehouse',
    city: 'Zürich',
    idempotencyKey: 'wh-1',
  }),

  warehouse_update: (fx) => {
    const wh = fx.call('warehouse_create', { code: 'BE-01', name: 'Bern Lager', idempotencyKey: 'whu-seed' });
    return {
      workspaceId: fx.workspaceId,
      warehouseId: wh.warehouse.id,
      patch: { name: 'Bern Hauptlager', city: 'Bern' },
      idempotencyKey: 'whu-1',
    };
  },

  warehouse_set_default: (fx) => {
    // The first warehouse becomes the default automatically; the second is non-default, so setting it
    // default is a real transition (and demotes the first).
    fx.call('warehouse_create', { code: 'W-A', name: 'Lager A', idempotencyKey: 'whsd-a' });
    const b = fx.call('warehouse_create', { code: 'W-B', name: 'Lager B', idempotencyKey: 'whsd-b' });
    return { workspaceId: fx.workspaceId, warehouseId: b.warehouse.id, idempotencyKey: 'whsd-1' };
  },

  warehouse_archive: (fx) => {
    // Archive the SECOND (non-default, empty) warehouse: the default cannot be archived.
    fx.call('warehouse_create', { code: 'W-KEEP', name: 'Behalten', idempotencyKey: 'wha-keep' });
    const gone = fx.call('warehouse_create', { code: 'W-GONE', name: 'Auslaufend', idempotencyKey: 'wha-gone' });
    return { workspaceId: fx.workspaceId, warehouseId: gone.warehouse.id, idempotencyKey: 'wha-1' };
  },

  location_create: (fx) => {
    const wh = fx.call('warehouse_create', { code: 'LC-WH', name: 'Lager', idempotencyKey: 'lc-wh' });
    return {
      workspaceId: fx.workspaceId,
      warehouseId: wh.warehouse.id,
      code: 'RECV',
      name: 'Receiving Dock',
      locationType: 'staging',
      idempotencyKey: 'lc-1',
    };
  },

  location_update: (fx) => {
    const wh = fx.call('warehouse_create', { code: 'LU-WH', name: 'Lager', idempotencyKey: 'lu-wh' });
    const loc = fx.call('location_create', {
      warehouseId: wh.warehouse.id,
      code: 'A-01',
      name: 'Aisle A',
      idempotencyKey: 'lu-loc',
    });
    return {
      workspaceId: fx.workspaceId,
      locationId: loc.location.id,
      patch: { name: 'Aisle A (Nord)', locationType: 'aisle' },
      idempotencyKey: 'lu-1',
    };
  },

  location_set_default: (fx) => {
    const wh = fx.call('warehouse_create', { code: 'LSD-WH', name: 'Lager', idempotencyKey: 'lsd-wh' });
    // The first location becomes the warehouse default; the second is non-default.
    fx.call('location_create', { warehouseId: wh.warehouse.id, code: 'L-A', name: 'A', idempotencyKey: 'lsd-a' });
    const b = fx.call('location_create', { warehouseId: wh.warehouse.id, code: 'L-B', name: 'B', idempotencyKey: 'lsd-b' });
    return { workspaceId: fx.workspaceId, locationId: b.location.id, idempotencyKey: 'lsd-1' };
  },

  location_archive: (fx) => {
    const wh = fx.call('warehouse_create', { code: 'LA-WH', name: 'Lager', idempotencyKey: 'la-wh' });
    // Archive the SECOND (non-default, empty) location: the default cannot be archived.
    fx.call('location_create', { warehouseId: wh.warehouse.id, code: 'K-A', name: 'Behalten', idempotencyKey: 'la-a' });
    const gone = fx.call('location_create', { warehouseId: wh.warehouse.id, code: 'K-B', name: 'Weg', idempotencyKey: 'la-b' });
    return { workspaceId: fx.workspaceId, locationId: gone.location.id, idempotencyKey: 'la-1' };
  },

  inventory_ensure_default_location: (fx) => ({ workspaceId: fx.workspaceId }),
  // --- H03, depreciation method enablement (the only H03 write; the calculators are pure reads) ---
  // Disabling a method is workspace state, no asset needed. Idempotent on the (workspace, method) row.
  asset_depreciation_method_set_enabled: (fx) => ({
    workspaceId: fx.workspaceId,
    methodKey: 'declining_balance',
    enabled: false,
    idempotencyKey: 'adm-1',
  }),

  // --- J01, lot & serial tracking (Wave 13, inventory, plain master data, no money path) ---------
  // Each scenario seeds a stockable, zero-stock item (and, where needed, its tracking mode / a lot or
  // serial) through the real verbs, then returns the input for the verb under test. Fresh items carry
  // no movements, so the zero-stock mode guard and the balance-derived archive guards all pass.
  item_set_tracking_mode: (fx) => {
    const item = fx.call('create_item', {
      workspaceId: fx.workspaceId,
      name: 'Tracked Widget',
      defaultUnitPriceMinor: 1000,
      trackStock: true,
      idempotencyKey: 'istm-item',
    });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, mode: 'lot', idempotencyKey: 'istm-1' };
  },

  lot_create: (fx) => {
    const item = fx.call('create_item', { name: 'Lot Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'lc-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'lc-mode' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, number: 'L-2026-001', expiryDate: '2027-01-01', idempotencyKey: 'lc-1' };
  },

  lot_update: (fx) => {
    const item = fx.call('create_item', { name: 'Lot Widget U', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'lu-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'lu-mode' });
    const lot = fx.call('lot_create', { itemId: item.item.id, number: 'L-U-001', idempotencyKey: 'lu-lot' });
    return { workspaceId: fx.workspaceId, lotId: lot.lot.id, patch: { supplierReference: 'PO-42', notes: 'geprüft' }, idempotencyKey: 'lu-1' };
  },

  lot_item_days_set: (fx) => {
    const item = fx.call('create_item', { name: 'Lot Widget D', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'lid-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'lid-mode' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, shelfLifeDays: 365, minRemainingDays: 90, idempotencyKey: 'lid-1' };
  },

  lot_set_status: (fx) => {
    const item = fx.call('create_item', { name: 'Lot Widget S', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'lss-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'lss-mode' });
    const lot = fx.call('lot_create', { itemId: item.item.id, number: 'L-S-001', idempotencyKey: 'lss-lot' });
    return { workspaceId: fx.workspaceId, lotId: lot.lot.id, status: 'held', idempotencyKey: 'lss-1' };
  },

  lot_merge: (fx) => {
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'stock.lot_merge', value: 'on', idempotencyKey: 'lm-set' });
    const item = fx.call('create_item', { name: 'Lot Widget M', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'lm-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'lm-mode' });
    const lot = (number) => fx.call('lot_create', { itemId: item.item.id, number, expiryDate: '2027-01-01', idempotencyKey: `lm-${number}` }).lot.id;
    const [fromLotId, toLotId] = [lot('L-M-001'), lot('L-M-002')];
    const { location } = fx.call('stock_location_upsert', { name: 'Lager M', idempotencyKey: 'lm-loc' });
    fx.call('inventory_move', { itemId: item.item.id, locationId: location.id, qty: 5, movementType: 'receipt', unitCostMinor: 700, lotId: fromLotId, effectiveDate: '2026-01-05', idempotencyKey: 'lm-in' });
    return { workspaceId: fx.workspaceId, fromLotId, toLotId, reason: 'gleiche Lieferung', effectiveDate: '2026-01-06', idempotencyKey: 'lm-1' };
  },

  lot_archive: (fx) => {
    const item = fx.call('create_item', { name: 'Lot Widget A', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'la-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'lot', idempotencyKey: 'la-mode' });
    const lot = fx.call('lot_create', { itemId: item.item.id, number: 'L-A-001', idempotencyKey: 'la-lot' });
    return { workspaceId: fx.workspaceId, lotId: lot.lot.id, idempotencyKey: 'la-arch-1' };
  },

  serial_create: (fx) => {
    const item = fx.call('create_item', { name: 'Serial Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'sc-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'serial', idempotencyKey: 'sc-mode' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, number: 'SN-0001', idempotencyKey: 'sc-1' };
  },

  serial_create_bulk: (fx) => {
    const item = fx.call('create_item', { name: 'Serial Widget B', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'scb-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'serial', idempotencyKey: 'scb-mode' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, numbers: ['SNB-1', 'SNB-2', 'SNB-3'], idempotencyKey: 'scb-1' };
  },

  serial_update: (fx) => {
    const item = fx.call('create_item', { name: 'Serial Widget U', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'su-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'serial', idempotencyKey: 'su-mode' });
    const serial = fx.call('serial_create', { itemId: item.item.id, number: 'SN-U-1', idempotencyKey: 'su-serial' });
    return { workspaceId: fx.workspaceId, serialId: serial.serial.id, patch: { notes: 'Gehäuse zerkratzt' }, idempotencyKey: 'su-1' };
  },

  serial_set_status: (fx) => {
    const item = fx.call('create_item', { name: 'Serial Widget S', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'sss-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'serial', idempotencyKey: 'sss-mode' });
    const serial = fx.call('serial_create', { itemId: item.item.id, number: 'SN-S-1', idempotencyKey: 'sss-serial' });
    return { workspaceId: fx.workspaceId, serialId: serial.serial.id, status: 'reserved', idempotencyKey: 'sss-1' };
  },

  serial_archive: (fx) => {
    const item = fx.call('create_item', { name: 'Serial Widget A', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'sa-item' });
    fx.call('item_set_tracking_mode', { itemId: item.item.id, mode: 'serial', idempotencyKey: 'sa-mode' });
    const serial = fx.call('serial_create', { itemId: item.item.id, number: 'SN-A-1', idempotencyKey: 'sa-serial' });
    // A serial must leave the in-stock statuses (available/reserved) before it can be archived.
    fx.call('serial_set_status', { serialId: serial.serial.id, status: 'scrapped', idempotencyKey: 'sa-scrap' });
    return { workspaceId: fx.workspaceId, serialId: serial.serial.id, idempotencyKey: 'sa-arch-1' };
  },

  // --- J02, the inventory movement ledger (money-path append-only quantity truth) ----------------
  inventory_move: (fx) => {
    const item = fx.call('create_item', { name: 'Move Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'imv-item' });
    const loc = fx.call('stock_location_upsert', { name: 'Lager', idempotencyKey: 'imv-loc' });
    return {
      workspaceId: fx.workspaceId,
      itemId: item.item.id,
      locationId: loc.location.id,
      qty: 25,
      movementType: 'receipt',
      unitCostMinor: 1500,
      effectiveDate: '2026-03-02',
      idempotencyKey: 'imv-1',
    };
  },
  // J02 US-J02.7: a place asks, another sends. The double call replays the memo: one request, one transfer pair.
  stock_request_save: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, ...stockRequestInput(fx, 'srs'), idempotencyKey: 'srs-1' };
  },
  stock_request_send: (fx) => {
    fx.deps.actor = 'studio';
    const r = fx.call('stock_request_save', { ...stockRequestInput(fx, 'srd'), idempotencyKey: 'srd-0' });
    return { workspaceId: fx.workspaceId, requestId: r.request.id, lines: [{ requestLineId: r.lines[0].id, qty: 4 }], effectiveDate: '2026-03-03', idempotencyKey: 'srd-1' };
  },
  stock_request_close: (fx) => {
    fx.deps.actor = 'studio';
    const r = fx.call('stock_request_save', { ...stockRequestInput(fx, 'src'), idempotencyKey: 'src-0' });
    return { workspaceId: fx.workspaceId, requestId: r.request.id, idempotencyKey: 'src-1' };
  },
  // J02 US-J02.8: a movement that repeats. The double call replays the memo: one repeat, one movement for the day.
  stock_repeat_save: (fx) => {
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, ...stockRepeatInput(fx, 'rps'), idempotencyKey: 'rps-1' };
  },
  stock_repeat_book: (fx) => {
    fx.deps.actor = 'studio';
    const r = fx.call('stock_repeat_save', { ...stockRepeatInput(fx, 'rpb'), idempotencyKey: 'rpb-0' });
    return { workspaceId: fx.workspaceId, repeatId: r.repeat.id, on: '2026-02-09', lines: [{ itemId: r.lines[0].itemId, qty: 3 }], effectiveDate: '2026-02-10', idempotencyKey: 'rpb-1' };
  },
  stock_repeat_skip: (fx) => {
    fx.deps.actor = 'studio';
    const r = fx.call('stock_repeat_save', { ...stockRepeatInput(fx, 'rpk'), idempotencyKey: 'rpk-0' });
    return { workspaceId: fx.workspaceId, repeatId: r.repeat.id, on: '2026-02-16', idempotencyKey: 'rpk-1' };
  },
  // J02 US-J02.10: containers with a deposit. The double call replays the memo: one row, one credit note, one entry.
  container_set: (fx) => {
    const s = containerSeed(fx, 'cts');
    return { workspaceId: fx.workspaceId, itemId: s.crate, holds: [{ itemId: s.bottle, qty: 12 }], idempotencyKey: 'cts-1' };
  },
  container_fill: (fx) => {
    const s = containerSeed(fx, 'ctf');
    const d = fx.call('create_document', { type: 'invoice', contactId: s.contactId, currency: 'CHF', lines: [{ itemId: s.bottle, description: 'Birnensaft', quantityMilli: 25000, unitPriceMinor: 150, taxCode: 'UST81' }], idempotencyKey: 'ctf-d' });
    return { workspaceId: fx.workspaceId, documentId: d.document.id, idempotencyKey: 'ctf-1' };
  },
  container_follow: (fx) => {
    const s = containerSeed(fx, 'ctw');
    fx.deps.actor = 'studio';
    fx.call('settings_set', { key: 'containers.follow', value: 'on', idempotencyKey: 'ctw-s' });
    const line = (itemId, quantityMilli, unitPriceMinor, taxCode) => ({ itemId, description: 'Ware', quantityMilli, unitPriceMinor, taxCode });
    const d = fx.call('create_document', { type: 'invoice', contactId: s.contactId, currency: 'CHF', lines: [line(s.bottle, 25000, 150, 'UST81'), line(s.crate, 1000, 1200, 'none')], idempotencyKey: 'ctw-d' });
    return { workspaceId: fx.workspaceId, documentId: d.document.id, lineId: d.lines[1].id, idempotencyKey: 'ctw-1' };
  },
  container_return: (fx) => {
    const s = containerSeed(fx, 'ctr', 3);
    return { workspaceId: fx.workspaceId, contactId: s.contactId, lines: [{ itemId: s.crate, qty: 2 }], idempotencyKey: 'ctr-1' };
  },
  container_keep: (fx) => {
    const s = containerSeed(fx, 'ctk', 3);
    return { workspaceId: fx.workspaceId, contactId: s.contactId, lines: [{ itemId: s.crate, qty: 1 }], taxCode: 'UST81', idempotencyKey: 'ctk-1' };
  },
  stock_repeat_close: (fx) => {
    fx.deps.actor = 'studio';
    const r = fx.call('stock_repeat_save', { ...stockRepeatInput(fx, 'rpc'), idempotencyKey: 'rpc-0' });
    return { workspaceId: fx.workspaceId, repeatId: r.repeat.id, idempotencyKey: 'rpc-1' };
  },
  inventory_transfer: (fx) => {
    const item = fx.call('create_item', { name: 'Xfer Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'itr-item' });
    const a = fx.call('stock_location_upsert', { name: 'Lager A', idempotencyKey: 'itr-a' });
    const b = fx.call('stock_location_upsert', { name: 'Lager B', idempotencyKey: 'itr-b' });
    // Seed enough on-hand at the source that the transfer does not overdraw it (negative stock off).
    fx.call('inventory_move', {
      itemId: item.item.id,
      locationId: a.location.id,
      qty: 40,
      movementType: 'receipt',
      unitCostMinor: 1500,
      effectiveDate: '2026-03-01',
      idempotencyKey: 'itr-recv',
    });
    return {
      workspaceId: fx.workspaceId,
      itemId: item.item.id,
      fromLocationId: a.location.id,
      toLocationId: b.location.id,
      qty: 10,
      effectiveDate: '2026-03-03',
      idempotencyKey: 'itr-1',
    };
  },
  inventory_set_config: (fx) => ({ workspaceId: fx.workspaceId, allowNegativeStock: true, idempotencyKey: 'icfg-1' }),

  // --- J04, cycle count / stocktake (money path by way of J02: commit mints only inventory_move) ---
  // Each write seeds its own session through J04's own verbs. The gate's double call proves the
  // money-path invariant on ROWS: a replayed commit mints ONE set of movements, and a replayed count /
  // approve / recount / cancel touches nothing a second time. A movementReadSeed gives book_qty = 12
  // at the freeze; a count of 17 makes a +5 variance the commit posts as one adjustment movement.
  inventory_stocktake_create: (fx) => {
    movementReadSeed(fx, 'stc');
    return { workspaceId: fx.workspaceId, type: 'full', freezeAt: '2026-04-01', idempotencyKey: 'stc-1' };
  },
  inventory_stocktake_count: (fx) => {
    const m = movementReadSeed(fx, 'stcn');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'stcn-sess' });
    return {
      workspaceId: fx.workspaceId,
      sessionId: s.session.id,
      lines: [{ itemId: m.itemId, locationId: m.locationId, countedQty: 12 }],
      idempotencyKey: 'stcn-1',
    };
  },
  inventory_stocktake_approve_lines: (fx) => {
    const m = movementReadSeed(fx, 'stap');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'stap-sess' });
    fx.call('inventory_stocktake_count', {
      sessionId: s.session.id,
      lines: [{ itemId: m.itemId, locationId: m.locationId, countedQty: 20 }],
      idempotencyKey: 'stap-cnt',
    });
    // D284 dec-6: a person approves a stocktake difference (an agent seat is refused person_only).
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, sessionId: s.session.id, lineIds: 'all_review_required', idempotencyKey: 'stap-1' };
  },
  inventory_stocktake_request_recount: (fx) => {
    const m = movementReadSeed(fx, 'strc');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'strc-sess' });
    const counted = fx.call('inventory_stocktake_count', {
      sessionId: s.session.id,
      lines: [{ itemId: m.itemId, locationId: m.locationId, countedQty: 5 }],
      idempotencyKey: 'strc-cnt',
    });
    return { workspaceId: fx.workspaceId, sessionId: s.session.id, lineIds: [counted.updatedLines[0].id], idempotencyKey: 'strc-1' };
  },
  inventory_stocktake_commit: (fx) => {
    const m = movementReadSeed(fx, 'stcm');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'stcm-sess' });
    fx.call('inventory_stocktake_count', {
      sessionId: s.session.id,
      lines: [{ itemId: m.itemId, locationId: m.locationId, countedQty: 17 }],
      idempotencyKey: 'stcm-cnt',
    });
    // D284 dec-6: approving a difference is a person's act (an agent seat is refused person_only).
    personCall(fx, 'inventory_stocktake_approve_lines', { sessionId: s.session.id, lineIds: 'all_review_required', idempotencyKey: 'stcm-ap' });
    return { workspaceId: fx.workspaceId, sessionId: s.session.id, idempotencyKey: 'stcm-1' };
  },
  inventory_stocktake_cancel: (fx) => {
    movementReadSeed(fx, 'stcx');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'stcx-sess' });
    return { workspaceId: fx.workspaceId, sessionId: s.session.id, idempotencyKey: 'stcx-1' };
  },

  // --- J05, inventory adjustments & reasons (money path by way of J02: an adjustment is minted ONLY
  // through inventory_move, movement_type adjustment). The reason catalog is pure master data; the
  // three adjustment writes seed a reason + a receipt, then mint. The gate's double call proves the
  // money-path invariant on ROWS: a replayed adjust / batch / reverse mints ONE movement, never two.
  inventory_reason_create: (fx) => ({
    workspaceId: fx.workspaceId,
    code: 'SCHWUND',
    name: 'Schwund',
    category: 'shrinkage',
    requiresNote: false,
    idempotencyKey: 'irc-1',
  }),
  inventory_reason_update: (fx) => {
    const r = fx.call('inventory_reason_create', { code: 'BESCHAED', name: 'Beschaedigung', category: 'damage', idempotencyKey: 'iru-seed' });
    return { workspaceId: fx.workspaceId, id: r.reason.id, name: 'Beschaedigung (Lager)', requiresNote: true, idempotencyKey: 'iru-1' };
  },
  inventory_reason_archive: (fx) => {
    const r = fx.call('inventory_reason_create', { code: 'FUND', name: 'Gefunden', category: 'found', idempotencyKey: 'ira-seed' });
    return { workspaceId: fx.workspaceId, id: r.reason.id, idempotencyKey: 'ira-1' };
  },
  inventory_adjust: (fx) => {
    const m = movementReadSeed(fx, 'iadj');
    const r = fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'iadj-rsn' });
    return {
      workspaceId: fx.workspaceId,
      itemId: m.itemId,
      locationId: m.locationId,
      qtyDelta: -2,
      reasonCodeId: r.reason.id,
      effectiveDate: '2026-03-05',
      idempotencyKey: 'iadj-1',
    };
  },
  inventory_adjust_batch: (fx) => {
    const m = movementReadSeed(fx, 'iadjb');
    const r = fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'iadjb-rsn' });
    return {
      workspaceId: fx.workspaceId,
      effectiveDate: '2026-03-05',
      lines: [{ itemId: m.itemId, locationId: m.locationId, qtyDelta: -1, reasonCodeId: r.reason.id }],
      idempotencyKey: 'iadjb-1',
    };
  },
  inventory_adjust_reverse: (fx) => {
    const m = movementReadSeed(fx, 'iadjr');
    const r = fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'iadjr-rsn' });
    const rev = fx.call('inventory_reason_create', { code: 'STORNO', name: 'Storno', category: 'reversal', idempotencyKey: 'iadjr-rev' });
    const adj = fx.call('inventory_adjust', {
      itemId: m.itemId,
      locationId: m.locationId,
      qtyDelta: -3,
      reasonCodeId: r.reason.id,
      effectiveDate: '2026-03-05',
      idempotencyKey: 'iadjr-adj',
    });
    return { workspaceId: fx.workspaceId, adjustmentId: adj.adjustment.id, reasonCodeId: rev.reason.id, idempotencyKey: 'iadjr-1' };
  },

  // --- I02, the goods receipt (money path by way of J02: stock, and only through inventory_move) --
  // Each write seeds its own world through D02's and I02's own verbs. The gate's double call is what
  // proves the money-path invariants on ROWS: a replayed post mints ONE set of movements and ONE set
  // of trail rows, and a replayed reverse writes no second compensation. `receiptDraft` returns a
  // DRAFT receipt against a freshly sent PO; `postedReceipt` posts it.
  goods_receipt_create: (fx) => {
    const po = amendablePo(fx, 'grc');
    return { workspaceId: fx.workspaceId, poId: po.poId, receivedAt: '2026-03-04', note: 'Teillieferung', idempotencyKey: 'grc-1' };
  },

  goods_receipt_upsert_lines: (fx) => {
    const d = receiptDraft(fx, 'gru');
    return {
      workspaceId: fx.workspaceId,
      grId: d.grId,
      ops: [{ op: 'add', poLineId: d.lineId, qty: 2 }],
      idempotencyKey: 'gru-1',
    };
  },

  goods_receipt_post: (fx) => {
    const d = receiptDraft(fx, 'grp');
    fx.call('goods_receipt_upsert_lines', { grId: d.grId, ops: [{ op: 'add', poLineId: d.lineId, qty: 4 }], idempotencyKey: 'grp-line' });
    return { workspaceId: fx.workspaceId, grId: d.grId, idempotencyKey: 'grp-1' };
  },

  goods_receipt_accept_lines: (fx) => {
    const d = receiptDraft(fx, 'gra');
    fx.call('goods_receipt_upsert_lines', {
      grId: d.grId,
      ops: [{ op: 'add', poLineId: d.lineId, qty: 3, inspectionStatus: 'pending' }],
      idempotencyKey: 'gra-line',
    });
    const posted = fx.call('goods_receipt_post', { grId: d.grId, idempotencyKey: 'gra-post' });
    return {
      workspaceId: fx.workspaceId,
      grId: d.grId,
      lineIds: [posted.goodsReceipt.lines[0].id],
      idempotencyKey: 'gra-1',
    };
  },

  goods_receipt_reject_lines: (fx) => {
    const d = receiptDraft(fx, 'grj');
    fx.call('goods_receipt_upsert_lines', {
      grId: d.grId,
      ops: [{ op: 'add', poLineId: d.lineId, qty: 3, inspectionStatus: 'pending' }],
      idempotencyKey: 'grj-line',
    });
    const posted = fx.call('goods_receipt_post', { grId: d.grId, idempotencyKey: 'grj-post' });
    return {
      workspaceId: fx.workspaceId,
      grId: d.grId,
      lineIds: [posted.goodsReceipt.lines[0].id],
      reason: 'Transportschaden',
      idempotencyKey: 'grj-1',
    };
  },

  goods_receipt_reverse: (fx) => {
    const gr = postedReceipt(fx, 'grr', 2);
    return { workspaceId: fx.workspaceId, grId: gr.grId, reason: 'Falsche Ware geliefert', idempotencyKey: 'grr-1' };
  },

  goods_receipt_cancel: (fx) => {
    const d = receiptDraft(fx, 'grx');
    return { workspaceId: fx.workspaceId, grId: d.grId, reason: 'Lieferung storniert', idempotencyKey: 'grx-1' };
  },

  // --- D236 Einkauf (A55 supplier returns): each write seeds a posted receipt through I02's own verbs. The double
  // call proves the money-path invariants on ROWS: a replayed send moves the goods out ONCE and gives the quantity
  // back to the order once, a replayed reverse writes no second compensation.
  supplier_return_create: (fx) => {
    const gr = postedReceipt(fx, 'src', 5);
    const grLineId = fx.call('goods_receipt_get', { grId: gr.grId }).goodsReceipt.lines[0].id;
    return { workspaceId: fx.workspaceId, grId: gr.grId, returnDate: '2026-03-04', reasonCode: 'defective', lines: [{ grLineId, qty: 2 }], idempotencyKey: 'src-1' };
  },
  supplier_return_update: (fx) => {
    const d = supplierReturnDraft(fx, 'sru');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, note: 'Kiste 2', lines: [{ grLineId: d.grLineId, qty: 1 }], idempotencyKey: 'sru-1' };
  },
  supplier_return_ask: (fx) => {
    const d = supplierReturnDraft(fx, 'sra');
    personSets(fx, 'supplier_returns.agreement', 'optional', 'sra-set');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, note: 'Per Telefon gefragt', idempotencyKey: 'sra-1' };
  },
  supplier_return_agree: (fx) => {
    const d = supplierReturnDraft(fx, 'srg');
    personSets(fx, 'supplier_returns.agreement', 'optional', 'srg-set');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, supplierRef: 'RMA-77', lines: [{ grLineId: d.grLineId, qty: 1, unitPriceMicro: 2_000_000 }], idempotencyKey: 'srg-1' };
  },
  supplier_return_decline: (fx) => {
    const d = supplierReturnDraft(fx, 'srd');
    personSets(fx, 'supplier_returns.agreement', 'optional', 'srd-set');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, reason: 'Sonderanfertigung', idempotencyKey: 'srd-1' };
  },
  supplier_return_send: (fx) => {
    const d = supplierReturnDraft(fx, 'srs');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, idempotencyKey: 'srs-1' };
  },
  supplier_return_cancel: (fx) => {
    const d = supplierReturnDraft(fx, 'srx');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, reason: 'doch behalten', idempotencyKey: 'srx-1' };
  },
  supplier_return_reverse: (fx) => {
    const d = sentSupplierReturn(fx, 'srr');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, reason: 'Lieferant nimmt nicht zurück', idempotencyKey: 'srr-1' };
  },
  supplier_return_link_credit: (fx) => {
    const d = sentSupplierReturn(fx, 'srl');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, creditRef: 'GS-2026-17', amountMinor: 5000, idempotencyKey: 'srl-1' };
  },
  supplier_return_close: (fx) => {
    const d = sentSupplierReturn(fx, 'srz');
    return { workspaceId: fx.workspaceId, returnId: d.returnId, reason: 'Lieferant lehnt ab', idempotencyKey: 'srz-1' };
  },
  supplier_return_reopen: (fx) => {
    const d = sentSupplierReturn(fx, 'sro');
    fx.call('supplier_return_close', { returnId: d.returnId, idempotencyKey: 'sro-close' });
    return { workspaceId: fx.workspaceId, returnId: d.returnId, reason: 'Gutschrift kommt doch', idempotencyKey: 'sro-1' };
  },
  supplier_bonus_agreement_set: (fx) => {
    const s = purchasingSeed(fx, 'sba');
    return { workspaceId: fx.workspaceId, supplierContactId: s.vendorId, year: 2026, rateBp: 200, thresholdRappen: 1000000, idempotencyKey: 'sba-1' };
  },

  // D236 (ek-gr-over): a facade over the human-only settings goods_receipts.over_receipt / .over_receipt_pct, so
  // the scenario runs as the Studio seat (an agent seat gets human_only, the settings_set rule).
  goods_receipt_set_config: (fx) => {
    fx.deps.actor = 'studio';
    return {
      workspaceId: fx.workspaceId,
      allowOverReceipt: true,
      overReceiptPct: 5,
      idempotencyKey: 'grcfg-1',
    };
  },
  // --- J03, advanced valuation methods (the valuation basis behind a balance-sheet figure) --------
  // The three policy writes. None posts a journal entry: J03 produces the number and J06 books it.
  // Each scenario drives the real path rather than a thin one, because rules 8 and 10 to 12 are
  // exactly as strong as what the scenario exercises.
  inventory_valuation_method_set_enabled: (fx) => ({
    workspaceId: fx.workspaceId,
    // standard_cost is registered and OFF by default, so enabling it is the real state change.
    method: 'standard_cost',
    enabled: true,
    idempotencyKey: 'ivme-1',
  }),
  inventory_valuation_set_default: (fx) => {
    // A real movement BEFORE the effective date, so the scenario drives the Stetigkeit guard's live
    // branch (a workspace that already has a ledger) rather than the empty-workspace shortcut. The
    // force plus reason is what the engine demands there, and the scenario has to satisfy it.
    movementReadSeed(fx, 'ivsd');
    return {
      workspaceId: fx.workspaceId,
      method: 'fifo',
      effectiveFrom: '2026-03-01',
      forceRevaluation: true,
      reason: 'Umstellung auf FIFO per Quartalsbeginn',
      idempotencyKey: 'ivsd-1',
    };
  },
  inventory_valuation_set_item_method: (fx) => {
    // A real item with a real movement, so the open-period guard is genuinely in play: the movement
    // sits BEFORE effectiveFrom, which is the case the guard must let through.
    const m = movementReadSeed(fx, 'ivsim');
    return {
      workspaceId: fx.workspaceId,
      itemId: m.itemId,
      method: 'fifo',
      effectiveFrom: '2026-06-01',
      reason: 'Chargenware neu nach FIFO',
      idempotencyKey: 'ivsim-1',
    };
  },
  // --- I03, landed cost allocation (money path: J02 cost movements + one A02 entry) ---------------
  // Each write seeds its own world through I02's own verbs (a posted goods receipt), so the gate's
  // double call proves the money-path invariants on ROWS: a replayed confirm mints ONE set of cost
  // movements and ONE journal, and a replayed reverse writes no second compensation.
  landed_cost_voucher_create: (fx) => {
    const gr = landedGrLine(fx, 'lcvc');
    return {
      workspaceId: fx.workspaceId,
      costLines: [{ componentType: 'freight', amountMinor: 45000, description: 'Seefracht' }],
      targetGrLineIds: [gr.grLineId],
      inventoryAccountId: fx.accId('1200'),
      clearingAccountId: fx.accId('2300'),
      allocationMethod: 'by_value',
      idempotencyKey: 'lcvc-1',
    };
  },
  landed_cost_allocate_confirm: (fx) => {
    const v = draftVoucher(fx, 'lcac');
    return { workspaceId: fx.workspaceId, voucherId: v.voucherId, idempotencyKey: 'lcac-1' };
  },
  landed_cost_reverse: (fx) => {
    const v = allocatedVoucher(fx, 'lcrv');
    return { workspaceId: fx.workspaceId, voucherId: v.voucherId, reason: 'Falsche Zuordnung', idempotencyKey: 'lcrv-1' };
  },
  // D236 Einkauf (slice LC): discard a draft; file the Veranlagungsverfügung on a voucher.
  landed_cost_voucher_cancel: (fx) => {
    const v = draftVoucher(fx, 'lcvx');
    return { workspaceId: fx.workspaceId, voucherId: v.voucherId, reason: 'doppelt erfasst', idempotencyKey: 'lcvx-1' };
  },
  landed_cost_set_evv: (fx) => {
    const v = draftVoucher(fx, 'lcev');
    return { workspaceId: fx.workspaceId, voucherId: v.voucherId, evvNumber: '26CHIM000000001', idempotencyKey: 'lcev-1' };
  },
  // --- D236 Einkauf (slice C2): the margin flag and the Veranlagungsverfügung on a receipt ---------------------
  item_set_margin_scheme: (fx) => {
    const item = fx.call('create_item', { name: 'Standuhr 1890', defaultUnitPriceMinor: 300000, idempotencyKey: 'ims-item' });
    // A money key a person sets (human_only): the scenario's own seat is the agent.
    getAction('settings_set').run({ ...fx.deps, actor: 'user_conformance' }, { workspaceId: fx.workspaceId, key: 'purchasing.margin_scheme', value: true, idempotencyKey: 'ims-set' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, marginScheme: true, idempotencyKey: 'ims-1' };
  },
  evv_file: (fx) => {
    const gr = postedReceipt(fx, 'evvf', 4);
    return { workspaceId: fx.workspaceId, entityKind: 'goods_receipt', entityId: gr.grId, evvNumber: '26CHIM000000009', idempotencyKey: 'evvf-1' };
  },

  // --- J06, valuation run & GL link (MONEY PATH, OP11: sub-ledger valuation posted to the GL) ------
  // Each write seeds its own world through J02's own verb (a real receipt), so the gate's double call
  // proves the money-path invariants on ROWS: a replayed create writes ONE draft, a replayed post
  // mints ONE journal, a replayed reverse writes no second compensation. The default 1200/4200 KMU
  // control accounts are seeded by mintWorkspace, so the delta posts against a real chart.
  inventory_valuation_create: (fx) => {
    movementReadSeed(fx, 'ivc');
    return { workspaceId: fx.workspaceId, asOf: '2026-03-31', idempotencyKey: 'ivc-1' };
  },
  inventory_valuation_post: (fx) => {
    movementReadSeed(fx, 'ivp');
    const draft = fx.call('inventory_valuation_create', { asOf: '2026-03-31', idempotencyKey: 'ivp-draft' });
    return { workspaceId: fx.workspaceId, runId: draft.run.id, idempotencyKey: 'ivp-1' };
  },
  inventory_valuation_reverse: (fx) => {
    movementReadSeed(fx, 'ivr');
    const draft = fx.call('inventory_valuation_create', { asOf: '2026-03-31', idempotencyKey: 'ivr-draft' });
    fx.call('inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'ivr-post' });
    return { workspaceId: fx.workspaceId, runId: draft.run.id, reason: 'Falsche Bewertung', idempotencyKey: 'ivr-1' };
  },
  inventory_valuation_discard: (fx) => {
    movementReadSeed(fx, 'ivd');
    const draft = fx.call('inventory_valuation_create', { asOf: '2026-03-31', idempotencyKey: 'ivd-draft' });
    return { workspaceId: fx.workspaceId, runId: draft.run.id, reason: 'Falscher Stichtag', idempotencyKey: 'ivd-1' };
  },
  inventory_writedown_set: (fx) => {
    const m = movementReadSeed(fx, 'iws');
    return { workspaceId: fx.workspaceId, itemId: m.itemId, asOf: '2026-03-31', netRealisableValueMinor: 1, reason: 'Nass geworden', idempotencyKey: 'iws-1' };
  },
  inventory_writedown_release: (fx) => {
    const m = movementReadSeed(fx, 'iwr');
    fx.call('inventory_writedown_set', { itemId: m.itemId, asOf: '2026-03-31', netRealisableValueMinor: 1, idempotencyKey: 'iwr-set' });
    return { workspaceId: fx.workspaceId, itemId: m.itemId, asOf: '2026-03-31', reason: 'Doch verkäuflich', idempotencyKey: 'iwr-1' };
  },
  // An item is asked about only when a version without statements had written it down: the run is booked as today and then
  // stripped of what that version did not know (J06 §11.12).
  inventory_writedown_takeover: (fx) => {
    const m = movementReadSeed(fx, 'iwt');
    fx.call('inventory_writedown_set', { itemId: m.itemId, asOf: '2026-03-31', netRealisableValueMinor: 1, idempotencyKey: 'iwt-set' });
    const draft = fx.call('inventory_valuation_create', { asOf: '2026-03-31', idempotencyKey: 'iwt-draft' });
    fx.call('inventory_valuation_post', { runId: draft.run.id, idempotencyKey: 'iwt-post' });
    fx.deps.store.db.exec('DROP TRIGGER IF EXISTS inventory_writedown_no_delete; DROP TRIGGER IF EXISTS inventory_valuation_line_no_update; DELETE FROM inventory_writedown; UPDATE inventory_valuation_line SET write_down_rappen = NULL;');
    const { seen } = fx.call('inventory_writedown_takeover_preview', { asOf: '2026-03-31' });
    return { workspaceId: fx.workspaceId, asOf: '2026-03-31', seen, lines: [{ itemId: m.itemId, netRealisableValueMinor: 1 }], reason: 'Preisliste geprüft', idempotencyKey: 'iwt-1' };
  },
  inventory_valuation_opening: (fx) => {
    const item = fx.call('create_item', { name: 'Opening Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: 'ivo-item' });
    return {
      workspaceId: fx.workspaceId,
      asOf: '2026-01-01',
      lines: [{ itemId: item.item.id, qty: 10, valueRappen: 15000 }],
      idempotencyKey: 'ivo-1',
    };
  },

  // --- A46 K1, the Konzern trunk: the group registry (person seat; a group is no workspace) ------
  // Both run as the Studio seat (PERSON_SEAT_VERBS): `group_set` is a person's act, and the bootstrap
  // grants `group.managers` to the seat that created the group. The second company is minted here.
  group_set: (fx) => {
    const second = getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Muster Tochter AG', idempotencyKey: 'k1-gs-ws' });
    return { name: 'Muster Gruppe', parentCompanyId: fx.workspaceId, members: [second.workspaceId], idempotencyKey: 'k1-gs-1' };
  },
  group_member_set: (fx) => {
    const studio = { ...fx.deps, actor: 'studio' };
    const second = getAction('create_workspace').run(studio, { name: 'Muster Tochter AG', idempotencyKey: 'k1-gm-ws' });
    const group = getAction('group_set').run(studio, { name: 'Muster Gruppe', parentCompanyId: fx.workspaceId, members: [second.workspaceId], idempotencyKey: 'k1-gm-g' });
    return { groupId: group.groupId, companyWorkspaceId: second.workspaceId, capitalShareBp: 6000, validFrom: '2026-01-01', idempotencyKey: 'k1-gm-1' };
  },

  // --- A46 K2: the Konzern chart, mapping, rates, partners, group keys and grants (person seat), the receiver's map ---
  group_setting_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-gss', 'off');
    return { groupId, key: 'group.depth', value: 'view', idempotencyKey: 'k2-gss-1' };
  },
  group_grant_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-ggs', 'off');
    return { groupId, seat: 'muster-buchhalterin', right: 'group.view', idempotencyKey: 'k2-ggs-1' };
  },
  group_chart_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-gcs', 'view');
    return { groupId, idempotencyKey: 'k2-gcs-1' };
  },
  group_account_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-gas', 'view');
    return { groupId, number: '1140', nameDe: 'Forderungen Konzern', type: 'asset', icRole: 'receivable', idempotencyKey: 'k2-gas-1' };
  },
  account_mapping_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-ams', 'view');
    return { groupId, companyWorkspaceId: fx.workspaceId, accountNumber: '1020', excluded: true, idempotencyKey: 'k2-ams-1' };
  },
  group_rate_set: (fx) => {
    const { groupId } = k2Group(fx, 'k2-grs', 'view');
    return { groupId, baseCurrency: 'EUR', asOf: '2026-03-01', period: 'month', rate: '0.9412', idempotencyKey: 'k2-grs-1' };
  },
  ic_partner_set: (fx) => {
    const { groupId, second } = k2Group(fx, 'k2-ips', 'intercompany');
    return { groupId, companyWorkspaceId: fx.workspaceId, partnerCompanyId: second, defaultExpenseAccount: '4400', idempotencyKey: 'k2-ips-1' };
  },

  // --- M01 US-M01.10 (D278.7), the instance table: no workspace; the Studio seat is the file holder (PERSON_SEAT_VERBS).
  instance_settings_set: () => ({ key: 'instance.admins', value: ['anna.admin@muster.example'], reason: 'Erste Admin', idempotencyKey: 'm01-iss-1' }),
  instance_settings_reset: (fx) => {
    const set = getAction('instance_settings_set').run(asFileHolderSeat(fx.deps), { key: 'instance.admins', value: ['anna.admin@muster.example'], idempotencyKey: 'm01-isr-set' });
    if (set.ok !== true) throw new Error(`instance_settings_reset scenario: ${JSON.stringify(set)}`);
    return { key: 'instance.admins', idempotencyKey: 'm01-isr-1' };
  },
  // --- M01 R1 (US-M01.47, .48): the instance roles, as the file holder. The named scenarios `instance-roles-*` with
  // their served persons live in test/instance/instance-roles-scenarios.test.mjs.
  instance_role_define: () => ({ name: 'Betrieb', rights: ['operations_read'], reason: 'Backups überwachen', idempotencyKey: 'm01-ird-1' }),
  instance_role_retire: (fx) => ({ roleId: instanceRole(fx, 'm01-irr'), idempotencyKey: 'm01-irr-1' }),
  instance_role_assign: (fx) => ({
    roleId: instanceRole(fx, 'm01-ira'),
    match: { by: 'email', value: 'ivo.betrieb@muster.example' },
    until: '2099-12-31',
    idempotencyKey: 'm01-ira-1',
  }),
  instance_role_unassign: (fx) => {
    const given = getAction('instance_role_assign').run(asFileHolderSeat(fx.deps), {
      roleId: instanceRole(fx, 'm01-iru'),
      match: { by: 'email', value: 'ivo.betrieb@muster.example' },
      idempotencyKey: 'm01-iru-set',
    });
    if (given.ok !== true) throw new Error(`instance_role_unassign scenario: ${JSON.stringify(given)}`);
    return { assignmentId: given.assignmentId, idempotencyKey: 'm01-iru-1' };
  },
  ic_document_send: (fx) => ({ workspaceId: fx.workspaceId, documentId: icIssuedToPartner(fx, 'k3-ids'), idempotencyKey: 'k3-ids-1' }),
  ic_document_take: (fx) => ({ ...icInOwnInbox(fx, 'k3-idt'), idempotencyKey: 'k3-idt-1' }),
  ic_document_reject: (fx) => ({ ...icInOwnInbox(fx, 'k3-idr'), reason: 'Nicht bestellt', idempotencyKey: 'k3-idr-1' }),
  ic_vat_map_set: (fx) => {
    const { second } = k2Group(fx, 'k2-ivm', 'intercompany');
    fx.call('vat_seed_defaults', {});
    return { workspaceId: fx.workspaceId, partnerCompanyId: second, senderCode: 'UST-N', senderRateBp: 260, receiverCode: 'VST-M26', idempotencyKey: 'k2-ivm-1' };
  },
};

/**
 * A46 K2: a group of the fixture's company (the parent) and a second one, set up by the Studio seat, at `depth`.
 * Returns { groupId, second }.
 */
function k2Group(fx, prefix, depth) {
  const studio = { ...fx.deps, actor: 'studio' };
  const second = getAction('create_workspace').run(studio, { name: 'Muster Service GmbH', idempotencyKey: `${prefix}-ws` });
  const group = getAction('group_set').run(studio, { name: 'Muster Gruppe', parentCompanyId: fx.workspaceId, members: [second.workspaceId], idempotencyKey: `${prefix}-g` });
  if (depth !== 'off') {
    const set = getAction('group_setting_set').run(studio, { groupId: group.groupId, key: 'group.depth', value: depth, idempotencyKey: `${prefix}-d` });
    if (set.ok !== true) throw new Error(`k2Group: ${JSON.stringify(set)}`);
  }
  return { groupId: group.groupId, second: second.workspaceId };
}

/**
 * A46 K3: an issued invoice of the fixture's company to a contact that stands for the group's second company, with the
 * mirror on. `linkedFirst` false issues it before the link, so nothing was handed over yet.
 */
function icIssuedToPartner(fx, prefix, linkedFirst = false) {
  const { groupId, second } = k2Group(fx, prefix, 'intercompany');
  fx.call('settings_set', { key: 'group.ic_mirror', value: 'draft', idempotencyKey: `${prefix}-on` });
  const { invoiceId, idempotencyKey } = SCENARIOS.issue_invoice(fx);
  const { document } = fx.call('get_document', { documentId: invoiceId });
  const link = () => {
    const set = getAction('ic_partner_set').run({ ...fx.deps, actor: 'studio' }, { groupId, companyWorkspaceId: fx.workspaceId, partnerCompanyId: second, contactId: document.contactId, idempotencyKey: `${prefix}-l` });
    if (set.ok !== true) throw new Error(`icIssuedToPartner: ${JSON.stringify(set)}`);
  };
  if (linkedFirst) link();
  const issued = fx.call('issue_invoice', { invoiceId, idempotencyKey });
  if (!linkedFirst) link();
  return linkedFirst ? issued.icMirror.itemId : invoiceId;
}

/** A46 K3: an invoice of the group's second company in the inbox of the fixture's company, not taken yet. */
function icInOwnInbox(fx, prefix) {
  const { groupId, second } = k2Group(fx, prefix, 'intercompany');
  const there = (verb, input) => {
    const r = getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: second, ...input });
    if (r.ok !== true) throw new Error(`icInOwnInbox ${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  there('settings_set', { key: 'group.ic_mirror', value: 'draft', idempotencyKey: `${prefix}-on` });
  there('set_creditor_profile', { creditorName: 'Muster Service GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  const customer = there('create_contact', { partyRole: 'customer', name: 'Muster Holding AG', address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: `${prefix}-c` }).contact.id;
  there('ic_partner_set', { groupId, companyWorkspaceId: second, partnerCompanyId: fx.workspaceId, contactId: customer, idempotencyKey: `${prefix}-l` });
  const draft = there('create_document', { type: 'invoice', contactId: customer, currency: 'CHF', lines: [{ description: 'Leistung', unitPriceMinor: 10000, taxCode: null }], idempotencyKey: `${prefix}-d` });
  const issued = there('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: `${prefix}-i` });
  return { workspaceId: fx.workspaceId, itemId: issued.icMirror.itemId };
}

/** I02: a DRAFT goods receipt against a freshly sent PO. Returns { grId, poId, lineId, locationId }. */
function receiptDraft(fx, prefix) {
  const po = amendablePo(fx, prefix);
  const created = fx.call('goods_receipt_create', {
    poId: po.poId,
    receivedAt: '2026-03-04',
    defaultLocationId: po.locationId,
    idempotencyKey: `${prefix}-gr`,
  });
  return { ...po, grId: created.goodsReceipt.id };
}

/** I02: a POSTED goods receipt for `qty` units of the PO's single line. Returns { grId, ... }. */
function postedReceipt(fx, prefix, qty) {
  const d = receiptDraft(fx, prefix);
  fx.call('goods_receipt_upsert_lines', {
    grId: d.grId,
    ops: [{ op: 'add', poLineId: d.lineId, qty }],
    idempotencyKey: `${prefix}-line`,
  });
  fx.call('goods_receipt_post', { grId: d.grId, idempotencyKey: `${prefix}-post` });
  return d;
}

/** A55: a DRAFT supplier return of 2 units against a posted receipt of 5. Returns { returnId, grId, grLineId }. */
function supplierReturnDraft(fx, prefix) {
  const gr = postedReceipt(fx, prefix, 5);
  const grLineId = fx.call('goods_receipt_get', { grId: gr.grId }).goodsReceipt.lines[0].id;
  const r = fx.call('supplier_return_create', { grId: gr.grId, returnDate: '2026-03-04', lines: [{ grLineId, qty: 2 }], idempotencyKey: `${prefix}-rc` });
  return { returnId: r.supplierReturn.id, grId: gr.grId, grLineId };
}

/** A55: a SENT supplier return (the goods are out, the quantity back on the order). */
function sentSupplierReturn(fx, prefix) {
  const d = supplierReturnDraft(fx, prefix);
  fx.call('supplier_return_send', { returnId: d.returnId, idempotencyKey: `${prefix}-rs` });
  return d;
}

/** I03: a posted goods receipt line I03 can allocate against. Returns { grLineId, itemId }. */
function landedGrLine(fx, prefix) {
  const gr = postedReceipt(fx, prefix, 10);
  const got = fx.call('goods_receipt_get', { grId: gr.grId });
  const line = got.goodsReceipt.lines[0];
  return { grLineId: line.id, itemId: line.itemId };
}

/** I03: a DRAFT landed-cost voucher against a posted receipt line. Returns { voucherId, grLineId }. */
function draftVoucher(fx, prefix) {
  const gr = landedGrLine(fx, prefix);
  const created = fx.call('landed_cost_voucher_create', {
    costLines: [{ componentType: 'freight', amountMinor: 45000, description: 'Seefracht' }],
    targetGrLineIds: [gr.grLineId],
    inventoryAccountId: fx.accId('1200'),
    clearingAccountId: fx.accId('2300'),
    allocationMethod: 'by_value',
    idempotencyKey: `${prefix}-voucher`,
  });
  return { voucherId: created.voucher.id, grLineId: gr.grLineId };
}

/** I03: a CONFIRMED (allocated) landed-cost voucher. Returns { voucherId, grLineId }. */
function allocatedVoucher(fx, prefix) {
  const v = draftVoucher(fx, prefix);
  fx.call('landed_cost_allocate_confirm', { voucherId: v.voucherId, idempotencyKey: `${prefix}-confirm` });
  return v;
}

/**
 * A submitted (pending_approval) requisition whose sole line carries a preferred supplier, so a later
 * convert resolves a PO with no supplier override. Returns { id }.
 */
/**
 * An ACTIVE fixed asset ready to depreciate (H04 scenarios): a straight-line category over 12 months,
 * an asset created under it, and a posted primary acquisition (H02) that moves it to `active` with a
 * CHF 12'000.00 cost base and 0% residual, so the H03 engine returns CHF 1'000.00 for any month after
 * acquisition. Returns the asset id.
 */
function depreciableAssetSeed(fx, prefix) {
  const cat = fx.call('asset_category_create', {
    code: `DEPR-${prefix}`,
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 12,
    glAssetAccountId: fx.accId('1500'),
    glAccumDeprAccountId: fx.accId('1510'),
    glDeprExpenseAccountId: fx.accId('6800'),
    idempotencyKey: `${prefix}-cat`,
  });
  const asset = fx.call('asset_create', {
    categoryId: cat.category.id,
    name: 'CNC Fräsmaschine',
    acquisitionDate: '2026-01-10',
    acquisitionCostRappen: 1200000,
    idempotencyKey: `${prefix}-seed`,
  });
  fx.call('asset_acquire', {
    assetId: asset.asset.id,
    date: '2026-01-10',
    acquisitionCostRappen: 1200000,
    creditAccountId: fx.accId('1020'),
    idempotencyKey: `${prefix}-acq`,
  });
  return asset.asset.id;
}

/** A DRAFT asset (no acquisition needed) for the H08 maintenance-log scenarios. */
function maintenanceAssetSeed(fx, prefix) {
  const cat = fx.call('asset_category_create', {
    code: `MNT-${prefix}`,
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 60,
    glAssetAccountId: fx.accId('1500'),
    glAccumDeprAccountId: fx.accId('1510'),
    glDeprExpenseAccountId: fx.accId('6800'),
    idempotencyKey: `${prefix}-cat`,
  });
  const asset = fx.call('asset_create', {
    categoryId: cat.category.id,
    name: 'Gabelstapler',
    acquisitionDate: '2026-04-01',
    acquisitionCostRappen: 3_200_000,
    idempotencyKey: `${prefix}-seed`,
  });
  return asset.asset.id;
}

/** D161.2: the agent seat raised the seeded requisition, so a person approves it. */
function approveRequisitionAsPerson(fx, requisitionId, idempotencyKey) {
  return getAction('requisition_approve').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, requisitionId, idempotencyKey });
}

/** D236 Einkauf (REQ): a stock item with nothing on hand below its point 10, with a supplier price. */
function reorderSeed(fx, key) {
  const vendor = fx.call('create_contact', { partyRole: 'vendor', name: `Teile ${key} AG`, idempotencyKey: `${key}-v` }).contact.id;
  const item = fx.call('create_item', { name: `Kette ${key}`, defaultUnitPriceMinor: 4900, idempotencyKey: `${key}-i` }).item.id;
  // D236 ek-use-vat-required: the explicit `none`, so a registered world fills the line code (see purchasingSeed).
  fx.deps.store.db.prepare("UPDATE item SET track_stock = 1, cost_price_minor = 2000, reorder_point_qty = 10, default_tax_code = 'none' WHERE workspace_id = ? AND id = ?").run(fx.workspaceId, item);
  fx.call('supplier_price_upsert', { supplierContactId: vendor, itemId: item, priceRappen: 2500, validFrom: '2026-01-01', idempotencyKey: `${key}-sp` });
  return { vendor, item };
}

/** D236 Einkauf (REQ): a workspace setting, set by a person (the fixture's own seat is the agent). */
function einkaufSetting(fx, key, value, idempotencyKey) {
  return getAction('settings_set').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, key, value, reason: 'Konformität', idempotencyKey });
}

/** D236 Einkauf (REQ): a draft PO from one supplier, a second supplier to ask, purchasing.alternatives on. */
function rfqSeed(fx, key) {
  const s = reorderSeed(fx, key);
  const other = fx.call('create_contact', { partyRole: 'vendor', name: `Andere ${key} GmbH`, idempotencyKey: `${key}-v2` }).contact.id;
  const poId = fx.call('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 5 }], idempotencyKey: `${key}-po` }).poId;
  einkaufSetting(fx, 'purchasing.alternatives', true, `${key}-set`);
  return { poId, other };
}

function requisitionSeed(fx, prefix) {
  const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: `${prefix}-v` }).contact.id;
  const r = fx.call('requisition_upsert', {
    neededBy: '2026-09-01',
    urgency: 'normal',
    lines: [{ description: 'Position A', qtyMilli: 2000, estimatedUnitCostRappen: 2500, preferredSupplierId: vendor }],
    idempotencyKey: `${prefix}-up`,
  });
  fx.call('requisition_submit', { requisitionId: r.requisition.id, idempotencyKey: `${prefix}-sub` });
  return { id: r.requisition.id, vendor };
}

/** A G09 plan holding one gl_history step over a real uploaded export (G13's scenarios seed this). */
function seedG13HistoryStep(fx, prefix) {
  const csv = [
    'Datum,BelegNr,Konto,Soll,Haben,Buchungstext',
    '2012-03-05,B-1,1000,10000,0,Bareinnahme',
    '2012-03-05,B-1,3400,0,10000,Ertrag',
    '',
  ].join('\n');
  const uploaded = fx.call('files_upload', {
    filename: `${prefix}-gl.csv`,
    mime: 'text/csv',
    contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
    idempotencyKey: `${prefix}-file`,
  });
  const planId = fx.call('migration_create_plan', {
    sourceSystem: 'csv',
    cutoverDate: '2020-01-01',
    localePack: 'ch',
    idempotencyKey: `${prefix}-plan`,
  }).planId;
  fx.call('migration_discover_source', { planId, fileIds: [uploaded.file.id] });
  const scope = fx.call('migration_set_scope', {
    planId,
    classes: [{ dataClass: 'gl_history', include: true }],
    idempotencyKey: `${prefix}-scope`,
  });
  return { planId, stepId: scope.steps.find((s) => s.dataClass === 'gl_history').stepId };
}

/** A G09 plan with one scoped step of `dataClass`, minted through the real verbs. */
function seedG09Step(fx, prefix, dataClass) {
  const planId = fx.call('migration_create_plan', {
    sourceSystem: 'csv',
    cutoverDate: '2020-01-01',
    localePack: 'ch',
    idempotencyKey: `${prefix}-plan`,
  }).planId;
  const scope = fx.call('migration_set_scope', {
    planId,
    classes: [{ dataClass, include: true }],
    idempotencyKey: `${prefix}-scope`,
  });
  return { planId, stepId: scope.steps[0].stepId };
}

/**
 * The E01 seed: one E00 file and one signer contact WITH an email (the engine refuses a signer
 * without one, `signer_email_missing`), both through their own verbs. Answers the file's sha256
 * too, because `sign_requests_complete` must reference the requested version's hash.
 */
function signRequestSeed(fx, seed) {
  const file = storedFile(fx, `${seed}-sig`);
  const contact = fx.call('create_contact', {
    partyRole: 'customer',
    name: 'Signatur AG',
    email: `unterschrift-${seed}@example.ch`,
    idempotencyKey: `${seed}-signer`,
  });
  return { fileId: file.id, sha256: file.sha256, signerContactId: contact.contact.id };
}

/** One stored file, seeded through E00's own upload verb, for the scenarios that need one to exist. */
function storedFile(fx, seed) {
  const created = fx.call('files_upload', {
    title: `Beleg ${seed}`,
    filename: `${seed}.pdf`,
    mime: 'application/pdf',
    contentBase64: Buffer.from(`%PDF-1.4 ${seed}`).toString('base64'),
    idempotencyKey: `${seed}-seed`,
  });
  return created.file;
}

/**
 * A configured workspace with a vendor, and the input for ONE gross CHF 1'081.00 supplier bill.
 *
 * It goes through A05's and C00's own verbs rather than writing rows, for the reason A14's
 * `issuedInvoice` gives: A17 derives every open amount from the ledger and resolves its tax code
 * through A05, so a bill or a contact faked into a table would give the scenarios a payable that
 * reconciles to nothing.
 *
 * `partyRole: 'vendor'`, and that is not incidental. A17 REFUSES a customer-only contact with
 * `needs_vendor`, because booking a purchase against a party that is only a customer is the mirror of
 * the 1100 reconciliation defect the wave critic found on the sales side.
 */
/** D241: an acquired asset (CHF 12'000 over 60 months), for the correction scenarios. */
function acquiredAsset(fx, seed) {
  const cat = fx.call('asset_category_create', {
    code: `MACH-${seed.toUpperCase()}`,
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 60,
    glAssetAccountId: fx.accId('1500'),
    glAccumDeprAccountId: fx.accId('1510'),
    glDeprExpenseAccountId: fx.accId('6800'),
    idempotencyKey: `as-${seed}-cat`,
  });
  const asset = fx.call('asset_create', { categoryId: cat.category.id, name: `Maschine ${seed}`, acquisitionDate: '2026-02-10', acquisitionCostRappen: 1200000, idempotencyKey: `as-${seed}-seed` });
  fx.call('asset_acquire', { assetId: asset.asset.id, date: '2026-02-10', acquisitionCostRappen: 1200000, creditAccountId: fx.accId('1020'), idempotencyKey: `as-${seed}-acq` });
  return asset.asset.id;
}

function privateShareVan(fx, seed) {
  fx.call('settings_set', { key: 'assets.private_use', value: true, reason: 'Konformität', idempotencyKey: `${seed}-pu-on` });
  const cat = fx.call('asset_category_create', {
    code: `FZG-${seed.toUpperCase()}`, name: 'Fahrzeuge', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: fx.accId('1530'), glAccumDeprAccountId: fx.accId('1539'), glDeprExpenseAccountId: fx.accId('6800'), idempotencyKey: `as-${seed}-cat`,
  });
  const van = fx.call('asset_create', { categoryId: cat.category.id, name: `Lieferwagen ${seed}`, acquisitionDate: '2026-03-15', acquisitionCostRappen: 4000000, privateShareBp: 90, idempotencyKey: `as-${seed}-van` });
  fx.call('asset_acquire', { assetId: van.asset.id, date: '2026-03-15', acquisitionCostRappen: 4000000, creditAccountId: fx.accId('1020'), idempotencyKey: `as-${seed}-acq` });
  return van.asset.id;
}

function vendorBillInput(fx, seed) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const vendor = fx.call('create_contact', {
    partyRole: 'vendor',
    name: 'Lieferant GmbH',
    idempotencyKey: `${seed}-vendor`,
  });
  return {
    workspaceId: fx.workspaceId,
    vendorId: vendor.contact.id,
    billDate: '2026-03-01',
    dueDate: '2026-03-31',
    vendorReference: `LG-${seed}-0042`,
    // Gross 1'081.00 at the 8.1% Normalsatz: net 1'000.00 plus Vorsteuer 81.00.
    amountMinor: 108100,
    amountIsGross: true,
    taxCode: 'VST-M',
    expenseAccountId: fx.accId('6500'),
    idempotencyKey: `${seed}-bill`,
  };
}

/**
 * 9100 Eröffnungsbilanz, the contra account `set_bank_opening_balance` books against.
 *
 * Created through `create_account` rather than written into the table, for the reason A19 states in
 * `core/banking/bankAccounts.ts`: the account is deliberately absent from A01's core seed, A04 owns
 * seeding it, and a row faked in here would give the opening entry a contra account that no chart
 * knows about.
 */
function openingBalanceAccount(fx, seed) {
  const created = fx.call('create_account', {
    number: '9100',
    name: 'Eröffnungsbilanz',
    type: 'equity',
    idempotencyKey: `${seed}-obacc`,
  });
  return created.accountId;
}

/**
 * D01: an item (stock-tracked, with a cost price) plus a location and one receipt, so a valuation or a
 * stocktake has something to value and freeze. `track_stock`/`cost_price_minor`/`reorder_point_qty`
 * are set straight on the row: the item CRUD does not expose them as top-level fields, and this seam
 * is exactly what D02/D03 will mint through later. Returns the ids.
 */
function stockSeed(fx, seed) {
  const item = fx.call('create_item', { name: 'Widget', defaultUnitPriceMinor: 5000, idempotencyKey: `${seed}-item` });
  fx.deps.store.db
    .prepare('UPDATE item SET track_stock = 1, cost_price_minor = ?, reorder_point_qty = ? WHERE workspace_id = ? AND id = ?')
    .run(2000, 5, fx.workspaceId, item.item.id);
  const loc = fx.call('stock_location_upsert', { name: 'Lager', idempotencyKey: `${seed}-loc` });
  fx.call('stock_move', {
    itemId: item.item.id,
    locationId: loc.location.id,
    qty: 10,
    reason: 'receipt',
    unitCostMinor: 2000,
    movedAt: '2026-03-01',
    idempotencyKey: `${seed}-recv`,
  });
  return { itemId: item.item.id, locationId: loc.location.id };
}

/**
 * J02: a stock-tracked item, a location and one receipt movement through the append-only ledger.
 * Returns { itemId, locationId, movementId }, the fixtures the movement-ledger read scenarios need.
 */
function movementReadSeed(fx, seed) {
  const item = fx.call('create_item', { name: 'Ledger Widget', defaultUnitPriceMinor: 1000, trackStock: true, idempotencyKey: `${seed}-item` });
  const loc = fx.call('stock_location_upsert', { name: 'Lager', idempotencyKey: `${seed}-loc` });
  const moved = fx.call('inventory_move', {
    itemId: item.item.id,
    locationId: loc.location.id,
    qty: 12,
    movementType: 'receipt',
    unitCostMinor: 1500,
    effectiveDate: '2026-03-02',
    idempotencyKey: `${seed}-recv`,
  });
  return { itemId: item.item.id, locationId: loc.location.id, movementId: moved.movement.id };
}

/**
 * D02: a vendor contact, a stock-tracked item (with a cost price for the receipt's unit cost) and a
 * stock location. The purchasing seam D02's write scenarios build on.
 *
 * D236 ek-use-vat-required: in a VAT-registered book every order line carries a code chosen on purpose, and
 * the shared restore world is registered by the time the purchasing scenarios run. The item carries the
 * explicit `none` (keine MWST), which `resolvePoLineTaxCode` fills onto its order lines without a tax_code
 * row, so the same scenarios run in a registered world and in a fresh, unregistered fixture (which fills
 * nothing and stores no code, as before).
 */
export function purchasingSeed(fx, seed) {
  const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant GmbH', idempotencyKey: `${seed}-vendor` });
  const item = fx.call('create_item', { name: 'Rohstoff', defaultUnitPriceMinor: 12000, idempotencyKey: `${seed}-item` });
  fx.deps.store.db
    .prepare("UPDATE item SET track_stock = 1, cost_price_minor = ?, default_tax_code = 'none' WHERE workspace_id = ? AND id = ?")
    .run(9000, fx.workspaceId, item.item.id);
  const loc = fx.call('stock_location_upsert', { name: 'Wareneingang', idempotencyKey: `${seed}-loc` });
  return { vendorId: vendor.contact.id, itemId: item.item.id, locationId: loc.location.id };
}

/**
 * I04: a fully received PO (10 units at net 100.00 = 1'000.00) plus a POSTED A17 bill of `grossMinor`
 * for the same supplier, so `match_three_way_evaluate` has a real triangle to score. Returns the ids.
 */
function seedThreeWayBill(fx, seed, grossMinor) {
  const s = purchasingSeed(fx, seed);
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 10, unitPriceRappen: 10000 }], idempotencyKey: `${seed}-po` });
  fx.call('po_send', { poId: po.poId, idempotencyKey: `${seed}-send` });
  const line = fx.call('po_get', { poId: po.poId }).lines[0].id;
  fx.call('receipt_record', { poId: po.poId, locationId: s.locationId, lines: [{ poLineId: line, qty: 10 }], idempotencyKey: `${seed}-recv` });
  const bill = fx.call('create_vendor_bill', {
    vendorId: s.vendorId,
    billDate: '2026-03-05',
    amountMinor: grossMinor,
    amountIsGross: true,
    taxCode: 'VST-M',
    expenseAccountId: fx.accId('6500'),
    idempotencyKey: `${seed}-bill`,
  });
  fx.call('post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: `${seed}-post` });
  return { poId: po.poId, billId: bill.vendorBillId, lineId: line, vendorId: s.vendorId, itemId: s.itemId, locationId: s.locationId };
}

/**
 * I01: a SENT purchase order with one open (un-received) line, the amendable world every OP14
 * versioning/amendment scenario starts from. Returns the PO id and its first line id.
 */
function amendablePo(fx, seed) {
  const s = purchasingSeed(fx, seed);
  const po = fx.call('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 6, unitPriceRappen: 10000 }], idempotencyKey: `${seed}-po` });
  fx.call('po_send', { poId: po.poId, idempotencyKey: `${seed}-send` });
  const lineId = fx.call('po_get', { poId: po.poId }).lines[0].id;
  return { ...s, poId: po.poId, lineId };
}

/** I01: an amendable PO with an OPEN draft amendment carrying one effective (valid) change op. */
function startedAmendment(fx, seed) {
  const w = amendablePo(fx, seed);
  const a = fx.call('po_amendment_start', { poId: w.poId, reason: 'Mengenerhöhung', idempotencyKey: `${seed}-start` });
  fx.call('po_amendment_update_lines', { amendmentId: a.amendment.id, changes: [{ op: 'change', poLineId: w.lineId, qty: 9 }], idempotencyKey: `${seed}-upd` });
  return { ...w, amendmentId: a.amendment.id };
}

/**
 * A minimal camt.053.001.08 statement carrying ONE booked entry, spelled out by hand rather than
 * templated from a library (the repo has no XML dependency, the `bazgFeed.ts` precedent). Every
 * element path matches the primary source the parser is pinned to (SPS 2.3, 20.02.2026): `Stmt/Id`,
 * `ElctrncSeqNb`, `Acct/Id/IBAN`, `Bal/Tp/CdOrPrtry/Cd` (mandatory OPBD+CLBD), and the entry's own
 * `Sts/Cd`, `BookgDt`/`ValDt`, `BkTxCd`.
 */
function camtFixtureXml({ statementId, seqNb = '1', iban, entryRef, amountMinor, creditDebit }) {
  const amount = (amountMinor / 100).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${statementId}-msg</MsgId><CreDtTm>2026-03-05T08:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${statementId}</Id><ElctrncSeqNb>${seqNb}</ElctrncSeqNb>
<FrToDt><FrDtTm>2026-03-01T00:00:00</FrDtTm><ToDtTm>2026-03-01T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">960.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Ntry><NtryRef>${entryRef}</NtryRef><Amt Ccy="CHF">${amount}</Amt><CdtDbtInd>${creditDebit}</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-01</Dt></BookgDt><ValDt><Dt>2026-03-01</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
}

/** A day-end camt.053 with no entries: number, day and the two balances (A36 §4.7 scenarios). */
function dayEndXml({ statementId, seqNb, iban, date, openingMinor, closingMinor }) {
  const amt = (m) => (m / 100).toFixed(2);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${statementId}-msg</MsgId><CreDtTm>${date}T22:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${statementId}</Id><ElctrncSeqNb>${seqNb}</ElctrncSeqNb>
<FrToDt><FrDtTm>${date}T00:00:00</FrDtTm><ToDtTm>${date}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${amt(openingMinor)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${amt(closingMinor)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
</Stmt></BkToCstmrStmt></Document>`;
}

/**
 * A36 §4.7: a Bankkonto whose books hold day-end statements 1 and 3, the second opening exactly on the
 * first's close, so the hole at 2 CHAINS and may be confirmed. Returns the confirm verbs' fixed input.
 */
function chainedGapAccount(fx, seed) {
  // The confirmation is a PERSON's act: the engine refuses a governed seat (`human_only`), and the harness
  // default seat is the agent, so these scenarios run as the local Studio seat, the person at the button.
  fx.deps.actor = 'studio';
  const bankAccountId = bankAccount(fx, seed);
  const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
  const first = fx.call('import_camt', {
    bankAccountId,
    xml: dayEndXml({ statementId: `${seed}-S1`, seqNb: '1', iban, date: '2026-03-02', openingMinor: 100000, closingMinor: 100000 }),
    idempotencyKey: `${seed}-s1`,
  });
  const third = fx.call('import_camt', {
    bankAccountId,
    xml: dayEndXml({ statementId: `${seed}-S3`, seqNb: '3', iban, date: '2026-03-04', openingMinor: 100000, closingMinor: 100000 }),
    idempotencyKey: `${seed}-s3`,
  });
  return { bankAccountId, afterStatementId: first.statementId, beforeStatementId: third.statementId };
}

/**
 * A39: one bank line brought in by a REAL camt import on a fresh Bankkonto (the published SIX sample
 * IBAN the register takes), so every inbox scenario decides a line that exists exactly as a statement
 * would leave it. Returns the ids the decision verbs need.
 */
function importedLine(fx, seed, amountMinor, creditDebit) {
  const bankAccountId = bankAccount(fx, seed);
  const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
  const imported = fx.call('import_camt', {
    bankAccountId,
    xml: camtFixtureXml({ statementId: `${seed.toUpperCase()}-STMT`, iban, entryRef: `${seed.toUpperCase()}-NTRY`, amountMinor, creditDebit }),
    idempotencyKey: `${seed}-import`,
  });
  const bankTxnId = fx.deps.store.db
    .prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?')
    .get(fx.workspaceId, imported.statementId).id;
  return { bankAccountId, bankTxnId, statementId: imported.statementId };
}

/**
 * D167: like `importedLine`, but the camt entry names its counterparty (an INVENTED name and the
 * invented IBAN with a correct check pair the A39 suite already uses), so a standard has a key.
 */
function importedPartyLine(fx, seed, amountMinor, creditDebit, onBankAccountId = undefined) {
  // D177: a second line of one scenario reuses the scenario's Bankkonto (one IBAN registers once).
  const bankAccountId = onBankAccountId ?? bankAccount(fx, seed);
  const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
  const party = creditDebit === 'CRDT' ? 'Dbtr' : 'Cdtr';
  const rltd = `<NtryDtls><TxDtls><RltdPties><${party}><Pty><Nm>Papeterie Lindenhof AG</Nm></Pty></${party}><${party}Acct><Id><IBAN>CH5604835012345678009</IBAN></Id></${party}Acct></RltdPties></TxDtls></NtryDtls>`;
  const xml = camtFixtureXml({ statementId: `${seed.toUpperCase()}-STMT`, iban, entryRef: `${seed.toUpperCase()}-NTRY`, amountMinor, creditDebit }).replace(
    '</BkTxCd>\n</Ntry>',
    `</BkTxCd>\n${rltd}</Ntry>`,
  );
  const imported = fx.call('import_camt', { bankAccountId, xml, idempotencyKey: `${seed}-import` });
  const bankTxnId = fx.deps.store.db
    .prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?')
    .get(fx.workspaceId, imported.statementId).id;
  return { bankAccountId, bankTxnId, statementId: imported.statementId };
}

/**
 * A41.3: an open debit line and a captured receipt under review that states an amount, as the Studio seat
 * (the receipt verbs are a person's). Answers the line and the capture's document.
 */
function assignableReceipt(fx, seed) {
  fx.deps.actor = 'studio';
  const line = importedPartyLine(fx, seed, 5000, 'DBIT');
  const captureId = seedCapture(fx, seed);
  const fileId = fx.deps.store.db.prepare('SELECT document_id FROM captures WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, captureId).document_id;
  return { bankTxnId: line.bankTxnId, captureId, fileId };
}

/** A vendor bill drafted AND posted (`vendorBillInput`'s gross 1'081.00), for A20's debit scenarios. */
function postedVendorBill(fx, seed) {
  const created = fx.call('create_vendor_bill', vendorBillInput(fx, seed));
  fx.call('post_vendor_bill', { vendorBillId: created.vendorBillId, idempotencyKey: `${seed}-post` });
  return created.vendorBillId;
}

/**
 * N04: a Buchungsregel that EARNED its grant, as the Studio seat: the offer threshold set to 3, one statement
 * of four lines of the invented counterparty (the published sample IBAN of `importedPartyLine`, distinct
 * amounts five days apart, so none reads as a possible duplicate), a complete rule saved from the first,
 * and the other three booked exactly as it proposes. Answers the rule id.
 */
function restoredPower(fx, kind, ref) {
  const id = fx.deps.ids.next('rap'); // the shape a restore mints: what is not minted is not mapped in a later restore
  fx.deps.store.db.prepare('INSERT INTO restored_agent_power (id, workspace_id, kind, ref, created_at) VALUES (?, ?, ?, ?, ?)').run(id, fx.workspaceId, kind, ref, fx.deps.clock.now());
  return id;
}

function earnedRule(fx, seed) {
  fx.deps.actor = 'studio';
  fx.call('settings_set', { key: 'rules.autobook_offer_after', value: 3, reason: 'conformance', idempotencyKey: `${seed}-oa` });
  const bankAccountId = bankAccount(fx, seed);
  const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
  const amounts = [2100, 2200, 2300, 2400];
  const entries = amounts
    .map((minor, i) => {
      const day = `2026-03-${String(1 + i * 5).padStart(2, '0')}`;
      return `<Ntry><NtryRef>${seed.toUpperCase()}-N${i}</NtryRef><Amt Ccy="CHF">${(minor / 100).toFixed(2)}</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><RltdPties><Cdtr><Pty><Nm>Papeterie Lindenhof AG</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>CH5604835012345678009</IBAN></Id></CdtrAcct></RltdPties></TxDtls></NtryDtls></Ntry>`;
    })
    .join('\n');
  const total = amounts.reduce((a, b) => a + b, 0);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${seed}-msg</MsgId><CreDtTm>2026-03-20T08:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${seed.toUpperCase()}-STMT</Id><ElctrncSeqNb>1</ElctrncSeqNb>
<FrToDt><FrDtTm>2026-03-01T00:00:00</FrDtTm><ToDtTm>2026-03-16T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">${((100000 - total) / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
${entries}
</Stmt></BkToCstmrStmt></Document>`;
  const imported = fx.call('import_camt', { bankAccountId, xml, idempotencyKey: `${seed}-import` });
  const lines = fx.deps.store.db
    .prepare('SELECT id, entry_ref FROM bank_txn WHERE workspace_id = ? AND statement_id = ? ORDER BY entry_ref')
    .all(fx.workspaceId, imported.statementId)
    .map((r) => r.id);
  const ruleId = fx.call('set_bank_standard', { bankTxnId: lines[0], accountId: fx.accId('6500'), taxCode: null, idempotencyKey: `${seed}-rule` }).standard.id;
  for (let i = 1; i < lines.length; i += 1) {
    fx.call('book_bank_line', {
      bankTxnId: lines[i],
      target: { kind: 'accounts', legs: [{ accountId: fx.accId('6500'), amountMinor: amounts[i] }] },
      idempotencyKey: `${seed}-book-${i}`,
    });
  }
  return ruleId;
}

/**
 * N04: a rent Vorlage (6000 Miete asked, 2300 the rest), as the Studio seat, for the Dauerbuchung scenarios.
 * The fixture book has every period open, so a schedule's run would post or propose for real.
 */
function rentVorlage(fx, seed) {
  fx.deps.actor = 'studio';
  return fx.call('set_bank_standard', {
    scope: 'manual',
    label: `Miete ${seed}`,
    legs: [
      { accountId: fx.accId('6000'), taxCode: null, side: 'debit', amount: { kind: 'ask', label: 'Miete' } },
      { accountId: fx.accId('2300'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
    ],
    idempotencyKey: `${seed}-vorlage`,
  }).standard.id;
}

/** One registered Bankkonto, linked to the seeded 1020, for the A19 scenarios that need one to exist. */
/** D185: an invented clearing account (a balance account the KMU seed does not carry) for the settlement socket. */
/** D198: an invented feed of one sale, its fee and the payout of the rest. */
function settlementFeedDoc() {
  return {
    schema: 'till-settlement/v1',
    source: { system: 'Musterplattform', processor: 'Beispielzahl' },
    events: [
      { id: 'feed-sale-1', kind: 'sale', day: '2026-02-27', currency: 'CHF', amount: 42.5, net: 42.5, vat: null, refs: { feeWaived: false, test: false } },
      { id: 'feed-fee-1', kind: 'processing_fee', day: '2026-02-27', currency: 'CHF', amount: '-1.35', net: '-1.35', vat: null },
      { id: 'feed-payout-1', kind: 'bank_payout', day: '2026-03-02', currency: 'CHF', amount: '-41.15', net: '-41.15', vat: null, refs: { payoutId: 'po_conf_1' } },
    ],
  };
}

/** D198: the feed seam for a scenario: tokens in a Map, `doc` answered to any stored token. */
function memorySettlementFeed(doc) {
  const tokens = new Map();
  return {
    secretStore: 'memory',
    storeToken: (ref, token) => (tokens.set(ref, token), { ok: true }),
    deleteToken: (ref) => (tokens.delete(ref), { ok: true }),
    hasToken: (ref) => tokens.has(ref),
    fetchFeed: (req) => (tokens.has(req.tokenRef) ? { kind: 'response', status: 200, body: JSON.stringify(doc) } : { kind: 'no_token' }),
  };
}

/** D198: a saved source (as the Studio seat), its template and the feed seam. */
function seedSettlementFeed(fx, seed) {
  fx.deps.settlementFeed = memorySettlementFeed(settlementFeedDoc());
  const actor = fx.deps.actor;
  fx.deps.actor = 'studio';
  fx.call('set_settlement_source', {
    system: 'Musterplattform',
    processor: 'Beispielzahl',
    baseUrl: 'https://plattform.example',
    fromDate: '2026-02-01',
    feedToken: 'conformance_token_0123456789',
    idempotencyKey: `${seed}-src`,
  });
  fx.deps.actor = actor;
  fx.call('set_settlement_template', {
    system: 'Musterplattform',
    processor: 'Beispielzahl',
    clearingAccountId: settlementClearing(fx, seed),
    kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null }, processing_fee: { action: 'book', accountId: fx.accId('6900'), taxCode: null } },
    idempotencyKey: `${seed}-tpl`,
  });
}

/**
 * D216 W3: the import's scenarios drive the import's booking path, so they pin `settlement.book_with_bank_line` to
 * `transfer_only` (today's import, every event booked). The product default `breakdown` leaves every event to its
 * payout's booking (`book_settlement_payout`, `book_bank_line`), driven by its own scenario. Human-only: a person sets it.
 */
function pinImportBooks(fx, seed) {
  const actor = fx.deps.actor;
  fx.deps.actor = 'studio';
  fx.call('settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only', reason: 'conformance', idempotencyKey: `${seed}-pin` });
  fx.deps.actor = actor;
}

function settlementClearing(fx, seed) {
  const made = fx.call('create_account', { number: '1095', name: 'Durchlaufkonto Plattform', type: 'asset', idempotencyKey: `${seed}-1095` });
  return made.accountId;
}

function bankAccount(fx, seed) {
  const created = fx.call('create_bank_account', {
    name: 'Kantonalbank Kontokorrent',
    iban: 'CH93 0076 2011 6238 5295 7',
    currency: 'CHF',
    ledgerAccountId: fx.accId('1020'),
    idempotencyKey: `${seed}-bank`,
  });
  return created.bankAccountId;
}

/** D303: a Bankkonto, a sale and a payment through it, and a board the person changed (the agent names them). */
function insightsWorld(fx, seed) {
  bankAccount(fx, seed);
  fx.call('post_entry', { date: '2026-04-10', description: 'Barverkauf auf Bank', source: 'manual', idempotencyKey: `${seed}-in`, lines: [{ account: fx.accId('1020'), debit: 30000 }, { account: fx.accId('3200'), credit: 30000 }] });
  fx.call('post_entry', { date: '2026-05-04', description: 'Material per Bank', source: 'manual', idempotencyKey: `${seed}-out`, lines: [{ account: fx.accId('4000'), debit: 12000 }, { account: fx.accId('1020'), credit: 12000 }] });
  fx.call('insights_chart_update', { chartId: 'umsatz', changes: { type: 'line' }, forPerson: 'studio' });
}

/** turnover-2: the pulled feed of the turnover reads, in the Studio seat, and an Umsatz board that person changed. */
function turnoverBoardWorld(fx, seed) {
  seedSettlementFeed(fx, seed);
  fx.deps.actor = 'studio';
  fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-02-01', to: '2026-03-31', idempotencyKey: `${seed}-pull` });
  fx.call('turnover_chart_update', { chartId: 'umsatz', changes: { compare: 'previous_year' } });
}

/** A47: the account a prepayment made is booked to (bank.anzahlung_supplier_account), absent from the seed. */
function prepaymentAccount(fx) {
  fx.call('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'acc-1190' });
}

/** D237: a vendor for a recurring bill, and a monthly rent series of it from January (none drafted yet). */
function billSeriesVendor(fx, seed) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  return fx.call('create_contact', { partyRole: 'vendor', name: 'Vermieterin Synthetica AG', idempotencyKey: `${seed}-vendor` }).contact.id;
}
function billSeriesReady(fx, seed) {
  const vendor = billSeriesVendor(fx, seed);
  return fx.call('create_bill_series', { vendorId: vendor, title: 'Miete Büro', amountMinor: 250000, taxCode: 'none', expenseAccountId: fx.accId('6000'), cadence: 'monthly', startDate: '2026-01-01', idempotencyKey: `${seed}-series` }).billSeriesId;
}

/** A49: a posted bill and a draft credit of a tenth of it (CHF 108.10, Vorsteuer 8.10) that corrects it. */
function creditDraft(fx, seed) {
  const posted = fx.call('record_expense', vendorBillInput(fx, seed));
  const credit = fx.call('create_vendor_credit', { correctsBillId: posted.vendorBillId, creditDate: '2026-03-05', amountMinor: 10810, idempotencyKey: `${seed}-credit` });
  return { vendorCreditId: credit.vendorCreditId, billId: posted.vendorBillId };
}

/** D237: a synthetic pain.002.001.10 status report naming a run's MsgId and its transfers' EndToEndIds. */
export function pain002Xml(originalMsgId, txs, groupStatus = 'PART') {
  const tx = txs
    .map(([e2e, status, reason]) => `<TxInfAndSts><OrgnlEndToEndId>${e2e}</OrgnlEndToEndId><TxSts>${status}</TxSts>${reason ? `<StsRsnInf><Rsn><Cd>${reason}</Cd></Rsn></StsRsnInf>` : ''}</TxInfAndSts>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>STS-${originalMsgId}-${txs.length}</MsgId><CreDtTm>2026-03-21T08:00:00</CreDtTm></GrpHdr><OrgnlGrpInfAndSts><OrgnlMsgId>${originalMsgId}</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId><GrpSts>${groupStatus}</GrpSts></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><OrgnlPmtInfId>x</OrgnlPmtInfId>${tx}</OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;
}

/** A18's shared world: one POSTED open vendor bill, ready to batch. */
function payableBillReady(fx, seed) {
  const posted = fx.call('record_expense', vendorBillInput(fx, seed));
  return { billId: posted.vendorBillId, vendorId: posted.vendorBill.vendorId };
}

/** A18: a `draft` payment batch over one posted bill, its vendor's IBAN already on file. */
function batchReady(fx, seed, beforeRun = (_billId) => {}) {
  const { billId, vendorId } = payableBillReady(fx, seed);
  beforeRun(billId);
  const bankAccountId = bankAccount(fx, seed);
  personCall(fx, 'set_creditor_bank_profile', {
    vendorId,
    iban: 'CH93 0076 2011 6238 5295 7',
    idempotencyKey: `${seed}-cbp`,
  });
  const created = fx.call('create_payment_batch', {
    bankAccountId,
    itemIds: [billId],
    executionDate: '2027-01-11',
    idempotencyKey: `${seed}-batch`,
  });
  return { batchId: created.batchId, bankAccountId, billId, vendorId };
}

/**
 * A40's shared world: CHF 50'000 on a registered Bankkonto (posted against 2800), and one posted open
 * bill (due 31.3., so overdue at the fixture clock and payable today) whose vendor's IBAN is on file.
 */
function liquidityWorld(fx, seed) {
  const { billId, vendorId } = payableBillReady(fx, seed);
  const bankAccountId = bankAccount(fx, seed);
  personCall(fx, 'set_creditor_bank_profile', { vendorId, iban: 'CH93 0076 2011 6238 5295 7', idempotencyKey: `${seed}-cbp` });
  fx.call('post_entry', {
    date: '2026-07-01',
    source: 'manual',
    idempotencyKey: `${seed}-capital`,
    lines: [
      { account: fx.accId('1020'), debit: 5000000 },
      { account: fx.accId('2800'), credit: 5000000 },
    ],
  });
  return { billId, vendorId, bankAccountId };
}

/**
 * A21's shared world: an issued CHF 1'081.00 invoice, a registered Bankkonto, and a queued credit
 * carrying the invoice's OWN QRR (derived via `buildQrrReference`, the derivation A11 issues with
 * and A14 recognises) for the exact gross amount, so the credit scores `high` and an apply is
 * legal for the double-call. Returns both ids the decision verbs need.
 */
function qrCredit(fx, seed) {
  const inv = issuedInvoice(fx, seed);
  const doc = fx.call('get_document', { documentId: inv.id });
  const recorded = fx.call('record_incoming_credit', {
    bankAccountId: bankAccount(fx, seed),
    amountMinor: 108100,
    valueDate: '2026-03-01',
    reference: buildQrrReference(doc.document.number),
    payerName: 'Zahler AG',
    idempotencyKey: `${seed}-credit`,
  });
  return { creditId: recorded.credit.creditId, invoiceId: inv.id };
}

/**
 * A configured workspace with ONE issued invoice of gross CHF 1'081.00, for the A14 scenarios.
 *
 * It goes through A05, A09, A10 and A11's own verbs rather than writing rows, because A14 derives
 * every open amount from the ledger: an invoice faked into a table would give the payment scenarios
 * a receivable that reconciles to nothing.
 */
function issuedInvoice(fx, seed, contactId) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  // `contactId` lets a caller put a SECOND invoice on the SAME customer as an earlier one (the
  // `allocate_payment` scenario needs exactly that: a Guthaben parked for one customer, allocated
  // to that SAME customer's second open invoice, never a different customer's, per D80's X1 guard).
  // Left absent, a fresh contact is created exactly as before.
  const resolvedContactId =
    contactId ??
    fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Zahler AG',
      idempotencyKey: `${seed}-contact`,
    }).contact.id;
  const doc = fx.call('create_document', {
    type: 'invoice',
    contactId: resolvedContactId,
    currency: 'CHF',
    lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: `${seed}-doc`,
  });
  fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: `${seed}-issue` });
  return { id: doc.document.id, contactId: resolvedContactId };
}

/**
 * One valid call per READ verb that is worth driving on real data: `(fx) => input`.
 *
 * WHY THIS EXISTS ALONGSIDE `SCENARIOS`, AND WHY IT IS OPT-IN WHERE THAT ONE IS MANDATORY. The
 * standing read rule in `conformance.test.mjs` calls every read verb twice, once with the tenant
 * alone and once with every required field filled with `'no_such_id'`, and asserts the database did
 * not move. That covers the REJECTING read and the empty-workspace read. It never once reaches a
 * read's happy path, because no machine can invent a valid input (a `bankAccountId`, a UID). So a
 * read verb that writes only when it succeeds, which is the shape a "read" defect actually takes,
 * passes that rule untouched.
 *
 * MEASURED, not argued. Injecting one `ctx.audit.record` into `previewBankOpeningBalance` AFTER its
 * guards, so it fires only when the call succeeds, leaves the existing rule GREEN and turns this one
 * RED naming the verb. That is the whole gap, in one line of injected code.
 *
 * A row here fixes that for one verb: the gate calls it on a fixture set up through the engine's own
 * write verbs, requires the call to SUCCEED, calls it a second time and requires the identical
 * answer, and compares the WHOLE database including `audit_log` and `audit_head` before and after.
 * The audit tables are the point: they are an append-only hash chain with no uniqueness constraint
 * of any kind, so a read that stamped a row would leave every business table identical and still not
 * be a read.
 *
 * It is OPT-IN because making it mandatory would demand a hand-written valid input for all forty-odd
 * read verbs at once, and a gate that lands red teaches people to skip it. `SCENARIOS` is mandatory
 * because a WRITE with no scenario is the case where "nobody said how this is called" is worth
 * stopping the build for.
 *
 * WHERE A NEW ROW GOES: next to the verb's own capability, not at the bottom. "Appended at the end"
 * is not a property an object literal keeps, and it is not even true of the registry it mirrors: the
 * A19 block there is followed by A08 and A04.
 *
 * THE TWO ROWS BELOW WERE WRITTEN INDEPENDENTLY AND MERGED AS THEIR UNION, which is what `develop`'s
 * copy of this note asked whoever merged it to do: A07's `vat_export_ech0217` landed on `develop`
 * reproducing this structure from the A19 branch, because that branch was not landed yet and a read
 * verb needed somewhere to be exercised from. Both rows survive and the floor below counts both.
 */
/**
 * B03's shared world: a budgeted B00 project with one approved hour (B01), billed onto an A11
 * invoice (B02) and POSTED (A11 issue), so the costing reads have both a cost and a revenue side
 * to answer with. Returns the project id.
 */
function costingSeed(fx, prefix) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  fx.call('set_creditor_profile', {
    creditorName: 'Projekterfolg GmbH',
    address: { street: 'Musterweg', buildingNo: '12', zip: '9998', town: 'Musterwil', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const c = fx.call('create_contact', {
    partyRole: 'customer',
    name: 'Marge AG',
    address: { street: 'Musterstrasse', houseNo: '5', zip: '9997', city: 'Musterdorf', country: 'CH' },
    email: 'buchhaltung@marge.example',
    idempotencyKey: `${prefix}-contact`,
  });
  const p = fx.call('project_create', {
    name: 'Projekterfolg',
    contactId: c.contact.id,
    budgetMinor: 500000,
    budgetHours: 40,
    idempotencyKey: `${prefix}-proj`,
  });
  fx.call('rate_card_upsert', { scope: 'default', rateMinor: 14500, validFrom: '2026-01-01', idempotencyKey: `${prefix}-rate` });
  fx.call('time_log', { userId: 'user-g', projectId: p.project.id, startedAt: '2026-07-06T08:00:00.000Z', minutes: 60, idempotencyKey: `${prefix}-log` });
  const s = fx.call('time_submit', { period: '2026-07', idempotencyKey: `${prefix}-submit` });
  const a = fx.call('time_approve', { entryIds: s.entryIds, idempotencyKey: `${prefix}-approve` });
  const inv = fx.call('billing_generate_invoice', { contactId: c.contact.id, timeEntryIds: a.approvedEntryIds, idempotencyKey: `${prefix}-gen` });
  fx.call('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: `${prefix}-issue` });
  return { projectId: p.project.id, contactId: c.contact.id, invoiceId: inv.invoiceId };
}

export const READ_SCENARIOS = {
  // A46 K3: what this company handed to a partner company, listed and opened with its PDF.
  ic_mirror_status: (fx) => {
    icIssuedToPartner(fx, 'k3-ims', true);
    return [{ workspaceId: fx.workspaceId, direction: 'sent' }, { workspaceId: fx.workspaceId, direction: 'received' }];
  },
  ic_document_get: (fx) => ({ workspaceId: fx.workspaceId, direction: 'sent', itemId: icIssuedToPartner(fx, 'k3-idg', true), includePdf: true }),
  // D00 US-D00.80, .81 (P7): the questions about an item, and a few of them answered. An answer composes other reads, so the
  // whole-database snapshot is what holds that none of them writes.
  item_questions: (fx) => {
    const item = fx.call('create_item', { name: 'Kabel 3 x 1.5', unit: 'm', defaultUnitPriceMinor: 150, trackStock: true, idempotencyKey: 'iqs-item' }).item;
    return { workspaceId: fx.workspaceId, itemId: item.id };
  },
  item_answer: (fx) => {
    const item = fx.call('create_item', { name: 'Kabel 3 x 1.5', unit: 'm', defaultUnitPriceMinor: 150, costPriceMinor: 80, trackStock: true, idempotencyKey: 'ian-item' }).item;
    const locationId = fx.call('stock_location_upsert', { name: 'Regal', idempotencyKey: 'ian-loc' }).location.id;
    fx.call('stock_move', { itemId: item.id, locationId, qty: 40, reason: 'receipt', unitCostMinor: 80, idempotencyKey: 'ian-in' });
    const ask = (question, more = {}) => ({ workspaceId: fx.workspaceId, itemId: item.id, question, ...more });
    return [ask('how_much_free'), ask('where_stock'), ask('can_promise', { quantityMilli: 30000 }), ask('must_order'), ask('cheapest_supplier'), ask('unit_cost'), ask('sales_margin', { period: 'all' }), ask('sales_price')];
  },
  // D346 (US-A11.35): the real issue of a draft, always rolled back: with a question open and with its reason.
  issue_preview: (fx) => {
    fx.call('settings_set', { key: 'invoices.reference_required', value: 'reason', idempotencyKey: 'ipv-ask' });
    fx.call('settings_set', { key: 'invoices.reference_required_for', value: 'all', idempotencyKey: 'ipv-all' });
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Vorschau AG', idempotencyKey: 'ipv-contact' });
    const documentId = fx.call('create_document', { type: 'invoice', contactId: c.contact.id, lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 24000, taxCode: 'none' }], idempotencyKey: 'ipv-doc' }).document.id;
    return [{ workspaceId: fx.workspaceId, documentId }, { workspaceId: fx.workspaceId, documentId, overrideReason: 'telefonisch bestellt' }];
  },
  // A25 §11 (D311): the checks over a month with a round amount, a missing receipt and a marked entry. A check only
  // points: the whole-database snapshot holds that reading writes no event, no flag and no approval.
  review_checks: (fx) => {
    const posted = fx.call('post_entry', manualPost(fx.accId, 'rck-1', 200000));
    fx.call('post_entry', manualPost(fx.accId, 'rck-2'));
    fx.call('flag_entry', { entryId: posted.entryId, reason: 'Beleg fehlt', idempotencyKey: 'rck-f' });
    return [{ workspaceId: fx.workspaceId, period: '2026-03' }, { workspaceId: fx.workspaceId, period: '2026' }];
  },
  // D285 KR2 (US-A01.K32): «ohne Kostenstelle» over a book where 6500 is required and one cash purchase on it posted
  // without a cost centre under warn; the list names that line and writes nothing.
  axis_missing_list: (fx) => {
    fx.call('settings_set', { key: 'costing.account_rules', value: 'on', idempotencyKey: 'aml-on' });
    fx.call('account_axis_rule_set', { accountId: fx.accId('6500'), rule: 'required' });
    fx.call('post_entry', manualPost(fx.accId, 'aml-post'));
    return { workspaceId: fx.workspaceId };
  },
  // D285 KR1 (US-A01.K28): the dry run over a book with a project-tagged posted bill names its expense line and
  // writes nothing (the whole-database snapshot holds that).
  project_line_link_preview: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Projekt AG', idempotencyKey: 'pllp-cust' });
    const project = fx.call('project_create', { name: 'Ladenbau Bern', contactId: c.contact.id, idempotencyKey: 'pllp-proj' });
    fx.call('record_expense', { ...vendorBillInput(fx, 'pllp'), projectId: project.project.id });
    return { workspaceId: fx.workspaceId };
  },
  // --- Q04 L2 (D282): the shadow catalogue and the statutory table, read after a shadow write made the seed and
  // one override. The reads open the shadow file and write nothing, in the book or in the shadow.
  list_payroll_wagetypes: (fx) => {
    personCall(fx, 'payroll_wagetype_set', { number: '2000', name: 'Bonus Jahresende', idempotencyKey: 'lpw-set' });
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, includeRetired: true, history: true }];
  },
  list_payroll_statutory: (fx) => {
    personCall(fx, 'payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Merkblatt 2.01', idempotencyKey: 'lps-set' });
    return [{ workspaceId: fx.workspaceId, year: 2026 }, { workspaceId: fx.workspaceId, key: 'ahv.rate_total_pct' }];
  },
  // --- Q04 L3: person pay and insurers, read after a shadow write made their rows.
  payroll_person_pay_get: (fx) => {
    const { employeeId } = fx.call('hr_employee_upsert', { employee: { firstName: 'Mirta', lastName: 'Zellhofer', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: 'pppg-emp' });
    personCall(fx, 'payroll_person_pay_set', { employeeId, kind: 'basis', basis: 'hourly', amountMinor: 3500, validFrom: '2026-01-01', idempotencyKey: 'pppg-set' });
    return [{ workspaceId: fx.workspaceId, employeeId }, { workspaceId: fx.workspaceId, employeeId, asOf: '2026-01-01', history: true }];
  },
  list_payroll_insurers: (fx) => {
    personCall(fx, 'payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2026-01-01', idempotencyKey: 'lpi-set' });
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, asOf: '2026-01-01', history: true }];
  },
  // --- Q04 L4: the runs and the imported year values, read after shadow writes made their rows.
  list_payroll_runs: (fx) => {
    seedPayrollRun(fx, 'lpr', 'review');
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, month: '2026-06', all: true }];
  },
  payroll_run_get: (fx) => {
    const { draftId } = seedPayrollRun(fx, 'prg', 'calculate');
    return [{ workspaceId: fx.workspaceId, draftId }, { workspaceId: fx.workspaceId, draftId, recalculate: true }];
  },
  list_payroll_ytd: (fx) => {
    const employeeId = seedEmployee(fx, 'lpy', false);
    const contentBase64 = Buffer.from(`employee_id;gross;ahv_base;deductions\n${employeeId};1000.00;1000.00;50.00\n`).toString('base64');
    const { importId } = personCall(fx, 'payroll_ytd_import', { year: 2026, throughMonth: '2026-03', contentBase64, confirm: true, idempotencyKey: 'lpy-set' });
    return [{ workspaceId: fx.workspaceId, year: 2026 }, { workspaceId: fx.workspaceId, importId, history: true }];
  },
  payroll_year_choices_get: (fx) => {
    liveBook(fx);
    seedPayrollRun(fx, 'pyg', 'release');
    return [{ workspaceId: fx.workspaceId, year: 2026 }, { workspaceId: fx.workspaceId, year: 2027 }];
  },
  // --- A02, compose_entry (D152 amendment; critic R4-E3): BOTH modes, on a book that holds a draft and a
  // posted entry. A scenario may answer several inputs; the runner drives every one of them between ONE
  // snapshot and the next, so a compose_entry that touched a single row (the critic's mutation UPDATEd
  // every draft on each call) fails here. The posted entry carries the same VAT booking, so `decompose`
  // reads a real trace off each status.
  compose_entry: (fx) => {
    fx.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'cmp-vat' });
    const lines = [
      { account: fx.accId('6500'), debit: 9963, taxCode: 'VST-M', taxBase: 9963, taxAmount: 807 },
      { account: fx.accId('1170'), debit: 807 },
      { account: fx.accId('1020'), credit: 10770 },
    ];
    const draft = fx.call('save_draft', { date: '2026-03-02', lines, idempotencyKey: 'cmp-draft' });
    const posted = fx.call('post_entry', { date: '2026-03-02', source: 'manual', lines, idempotencyKey: 'cmp-post' });
    return [
      {
        workspaceId: fx.workspaceId,
        mode: 'expand',
        date: '2026-03-02',
        entryId: draft.entryId,
        lines: [
          { account: fx.accId('6500'), side: 'debit', amount: 10770, gross: true, taxCode: 'VST-M' },
          { account: fx.accId('1020'), side: 'credit', amount: 10770, gross: true },
        ],
      },
      { workspaceId: fx.workspaceId, mode: 'decompose', entryId: draft.entryId },
      { workspaceId: fx.workspaceId, mode: 'decompose', entryId: posted.entryId },
      // D175 (A39 §14.2): the bank line preview of a Buchungsregel, expanded on a real camt line. It reads
      // the rule and the line and must write nothing (the rule and the line are set up before the snapshot).
      (() => {
        const line = importedPartyLine(fx, 'cmp', 10770, 'DBIT');
        const rule = fx.call('set_bank_standard', {
          bankTxnId: line.bankTxnId,
          legs: [
            { accountId: fx.accId('6500'), taxCode: 'VST-M', amount: { kind: 'ask', label: 'Material' } },
            { accountId: fx.accId('6800'), taxCode: null, amount: { kind: 'rest' } },
          ],
          idempotencyKey: 'cmp-rule',
        }).standard;
        return { workspaceId: fx.workspaceId, mode: 'expand', bankTxnId: line.bankTxnId, target: { kind: 'rule', standardId: rule.id, asks: { 0: 10000 } } };
      })(),
      // D177 (A39 §16.1): a rule whose only unknown is COMPUTED previews with no ask at all (the
      // rule_computed proposal's own target): 1081/180 of 30.00 is 180.17 gross on the taxed leg.
      (() => {
        const existing = fx.deps.store.db.prepare('SELECT id FROM bank_account WHERE workspace_id = ? ORDER BY rowid LIMIT 1').get(fx.workspaceId).id;
        const line = importedPartyLine(fx, 'cmf', 3000, 'CRDT', existing);
        const rule = fx.call('set_bank_standard', {
          bankTxnId: line.bankTxnId,
          legs: [
            { accountId: fx.accId('3200'), taxCode: 'UST81', amount: { kind: 'factor', label: 'Bruttoumsatz', num: 1081, den: 180, explain: { vatBp: 810, feeBp: 990 } } },
            { accountId: fx.accId('6800'), taxCode: null, amount: { kind: 'rest' } },
          ],
          idempotencyKey: 'cmf-rule',
        }).standard;
        return { workspaceId: fx.workspaceId, mode: 'expand', bankTxnId: line.bankTxnId, target: { kind: 'rule', standardId: rule.id, asks: {} } };
      })(),
    ];
  },
  // --- A02 §4c, journal_summary: counts, value lists and folds over three equal bookings, one reversed, one of another
  // kind and a draft. The snapshot proves that looking (search, heads, an order, a page) writes nothing.
  journal_summary: (fx) => {
    const lines = [
      { account: fx.accId('6500'), debit: 2500 },
      { account: fx.accId('1020'), credit: 2500 },
    ];
    for (const n of [1, 2, 3]) fx.call('post_entry', { date: `2026-02-0${n}`, source: 'manual', description: `Papier ${n}`, lines, idempotencyKey: `jsu-${n}` });
    const wrong = fx.call('post_entry', { date: '2026-02-04', source: 'manual', description: 'Falsch', lines, idempotencyKey: 'jsu-wrong' });
    fx.call('reverse_entry', { entryId: wrong.entryId, date: '2026-02-05', idempotencyKey: 'jsu-rev' });
    fx.call('save_draft', { date: '2026-02-06', lines, idempotencyKey: 'jsu-draft' });
    return [
      { workspaceId: fx.workspaceId },
      { workspaceId: fx.workspaceId, from: '2026-02-01', to: '2026-02-28', q: 'papier', columns: { debit: '6500', amount: '<100' }, sort: { by: 'amount', dir: 'desc' }, hideReversed: true, foldFrom: 2, limit: 1 },
    ];
  },
  // --- A02 §4b, journal_numbering_plan (D178 point 2): the Belegnummer run inspected on a book that holds
  // numbered entries (a migrated one among them), an entry posted while numbering was OFF (so the catch-up
  // marker is set and the plan's would-assign list is non-empty), and a draft. The plan runs the catch-up's
  // planner; the snapshot proves it writes nothing (no number, no counter, no marker cleared).
  journal_numbering_plan: (fx) => {
    const lines = [
      { account: fx.accId('6500'), debit: 2500 },
      { account: fx.accId('1020'), credit: 2500 },
    ];
    fx.call('post_entry', { date: '2026-02-01', source: 'import', ref: '41', lines, idempotencyKey: 'jnp-migrated' });
    fx.call('post_entry', { date: '2026-02-02', source: 'manual', lines, idempotencyKey: 'jnp-native' });
    fx.call('settings_set', { key: 'ledger.belegnummer_mode', value: 'off', reason: 'Prüfung', idempotencyKey: 'jnp-off' });
    fx.call('post_entry', { date: '2026-02-03', source: 'manual', lines, idempotencyKey: 'jnp-unnumbered' });
    fx.call('settings_set', { key: 'ledger.belegnummer_mode', value: 'continue_migrated', reason: 'Prüfung', idempotencyKey: 'jnp-on' });
    fx.call('save_draft', { date: '2026-02-04', lines, idempotencyKey: 'jnp-draft' });
    return { workspaceId: fx.workspaceId };
  },
  // --- G24 K6b (US-G24.46), posting_events_list: the one door's declared events. The read is generated from
  // POSTING_EVENTS, so the scenario asserts every event is listed, each once, and that in K6b every line kind is
  // `explicit` and no event declares a role (round 5 LOW). The snapshot proves it writes nothing.
  posting_events_list: (fx) => {
    const input = { workspaceId: fx.workspaceId };
    const r = getAction('posting_events_list').run(fx.deps, input);
    if (r.ok !== true) throw new Error(`posting_events_list: ${JSON.stringify(r)}`);
    const listed = r.events.map((e) => e.event);
    const declared = Object.keys(POSTING_EVENTS);
    if (JSON.stringify(listed) !== JSON.stringify(declared)) throw new Error(`posting_events_list lists ${JSON.stringify(listed)}, POSTING_EVENTS declares ${JSON.stringify(declared)}`);
    for (const e of r.events) {
      if (JSON.stringify(e.lineKinds) !== '["explicit"]') throw new Error(`posting_events_list: ${e.event} has line kinds ${JSON.stringify(e.lineKinds)}, K6b posts explicit lines only`);
      if (e.roles.length !== 0) throw new Error(`posting_events_list: ${e.event} declares roles before K9a`);
    }
    return input;
  },
  // C00 US-C00.40: the templates for new customers, over a book that holds two and takes one by itself.
  contact_templates: (fx) => {
    const t = fx.call('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 30, defaultCurrency: 'EUR' }, idempotencyKey: 'ctl-a' });
    fx.call('contact_template_save', { name: 'Laden', values: { paymentTermsDays: 0 }, idempotencyKey: 'ctl-b' });
    personCall(fx, 'settings_set', { key: 'contacts.default_template', value: t.template.id, reason: 'Neue Kunden', idempotencyKey: 'ctl-set' });
    return { workspaceId: fx.workspaceId };
  },
  // D00 US-D00.71: the item number ranges with the number each gives next. The snapshot proves the read gives none away.
  item_number_ranges: (fx) => {
    fx.call('settings_set', { key: 'items.number.auto', value: 'on', idempotencyKey: 'inr-auto' });
    fx.call('settings_set', { key: 'items.number.ranges', value: '*=A-####,service=D-###@100', idempotencyKey: 'inr-ranges' });
    fx.call('create_item', { name: 'Pumpe', defaultUnitPriceMinor: 10000, idempotencyKey: 'inr-item' });
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, kind: 'service' }];
  },
  // --- A10 US-A10.15, list_number_ranges: the Nummernkreise read on a book that continued its quote series from
  // 347 (a person's settings_set, the key is human-only) and issued one. The read previews the next number of
  // every series; the snapshot proves it consumes none (no counter row written or moved).
  list_number_ranges: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Nummern AG', idempotencyKey: 'lnr-contact' });
    personCall(fx, 'settings_set', { key: 'documents.number_start.quote', value: 347, reason: 'Fortsetzung', idempotencyKey: 'lnr-start' });
    const q = fx.call('create_document', { type: 'quote', contactId: c.contact.id, lines: [{ description: 'Angebot', unitPriceMinor: 10000 }], idempotencyKey: 'lnr-doc' });
    fx.call('transition_document', { documentId: q.document.id, to: 'issued', idempotencyKey: 'lnr-issue' });
    return { workspaceId: fx.workspaceId };
  },
  // --- A11 US-A11.7, document_sheet: a draft invoice with a text and a page break, and the same invoice issued (drawn
  // from its snapshot). Laying out a sheet computes everything and stores nothing; the snapshot proves it.
  document_sheet: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Blatt AG', idempotencyKey: 'dsh-contact' });
    personCall(fx, 'settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Beleg ohne Zahlteil', idempotencyKey: 'dsh-allow' });
    const make = (k) => fx.call('create_document', { type: 'invoice', contactId: c.contact.id, lines: [{ description: 'Beratung\nProtokoll und Plan', unitPriceMinor: 10000 }], idempotencyKey: k }).document.id;
    const draft = make('dsh-draft');
    const issued = make('dsh-issued');
    fx.call('transition_document', { documentId: issued, to: 'issued', idempotencyKey: 'dsh-issue' });
    return [{ workspaceId: fx.workspaceId, documentId: draft }, { workspaceId: fx.workspaceId, documentId: issued }];
  },
  // --- A44 step 1 (D284, D290): the approval engine's three reads over a book whose order threshold is set
  // (settings_set) and that holds a submitted order above it. Each is a SELECT over the rules, the settings and the
  // document; the snapshot proves none writes (no request, no task, no decision, no rule row).
  approval_rules_list: (fx) => {
    fx.call('settings_set', { key: 'purchasing.approval_threshold_rappen', value: 100000, idempotencyKey: 'arl-thr' });
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, kind: 'purchase_order' }];
  },
  approval_route_preview: (fx) => {
    fx.call('settings_set', { key: 'purchasing.approval_threshold_rappen', value: 100000, idempotencyKey: 'arp-thr' });
    const vendor = fx.call('create_contact', { partyRole: 'vendor', name: 'Freigabe Lieferant AG', idempotencyKey: 'arp-v' }).contact.id;
    const item = fx.call('create_item', { name: 'Testartikel', defaultUnitPriceMinor: 1000, idempotencyKey: 'arp-i' }).item.id;
    const po = fx.call('po_upsert', { supplierContactId: vendor, lines: [{ itemId: item, qty: 1, unitPriceRappen: 150000 }], idempotencyKey: 'arp-po' });
    fx.call('po_submit', { poId: po.poId, idempotencyKey: 'arp-sub' });
    return [
      { workspaceId: fx.workspaceId, kind: 'purchase_order', documentId: po.poId },
      { workspaceId: fx.workspaceId, kind: 'purchase_order', amountMinor: 99999 },
      { workspaceId: fx.workspaceId, kind: 'vendor_bill', amountMinor: 500000, currency: 'EUR', fxRate: '0.93' },
    ];
  },
  approval_rules_check: (fx) => {
    fx.call('settings_set', { key: 'purchasing.approval_threshold_rappen', value: 100000, idempotencyKey: 'arc-thr' });
    fx.call('settings_set', { key: 'purchasing.approve_by_other', value: 'other_person', idempotencyKey: 'arc-4e' });
    return { workspaceId: fx.workspaceId };
  },
  // --- A40, payment timing: three pure reads over a really-proposed plan ------------------------
  // --- Q05 (D242): the payroll year reads a posted wage journal, an employee and a declared AHV wage; the
  // mapping list reads a saved mapping. Both are SELECTs; the snapshot proves each writes nothing.
  payroll_year: (fx) => {
    seedEmployee(fx, 'pyr');
    fx.call('wage_journal_post', {
      lines: [
        { accountNumber: '5000', debitMinor: 500000, description: 'Bruttolohn' },
        { accountNumber: '2260', creditMinor: 500000, description: 'Nettolohn' },
      ],
      entryDate: '2026-03-25',
      confirm: true,
      idempotencyKey: 'pyr-post',
    });
    fx.call('payroll_ahv_declared_set', { year: 2026, amountRappen: 500000, idempotencyKey: 'pyr-ahv' });
    return { workspaceId: fx.workspaceId, year: 2026 };
  },
  list_payroll_mappings: (fx) => {
    fx.call('payroll_mapping_save', { name: 'Lohnprogramm Liste', columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' }, idempotencyKey: 'lpm-save' });
    return { workspaceId: fx.workspaceId };
  },
  // The forecast recomputes every flow on each call and stores nothing (P5); the plan reads are
  // SELECTs over payment_plan / payment_plan_line. The snapshot proves each writes nothing.
  liquidity_forecast: (fx) => {
    liquidityWorld(fx, 'lqf');
    const plan = fx.call('liquidity_plan_propose', { floorMinor: 1000000, idempotencyKey: 'lqf-plan' });
    return { workspaceId: fx.workspaceId, planId: plan.planId, granularity: 'week' };
  },
  liquidity_plan_get: (fx) => {
    liquidityWorld(fx, 'lqg');
    const plan = fx.call('liquidity_plan_propose', { floorMinor: 1000000, idempotencyKey: 'lqg-plan' });
    return { workspaceId: fx.workspaceId, planId: plan.planId };
  },
  liquidity_plan_list: (fx) => {
    liquidityWorld(fx, 'lql');
    fx.call('liquidity_plan_propose', { floorMinor: 1000000, idempotencyKey: 'lql-plan' });
    return { workspaceId: fx.workspaceId };
  },
  // --- G00, workspace settings (D172): two pure reads over a really-overridden setting ------------
  settings_list: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 7, reason: 'kurz halten', idempotencyKey: 'sls-seed' });
    return { workspaceId: fx.workspaceId };
  },
  settings_get: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 7, reason: 'kurz halten', idempotencyKey: 'sgt-seed' });
    return { workspaceId: fx.workspaceId, key: 'checklists.attention_window_days' };
  },
  // D00 US-D00.25: the history of a really-changed item, proven inert.
  item_history: (fx) => {
    const item = fx.call('create_item', { name: 'Werkzeugwagen', defaultUnitPriceMinor: 24900, idempotencyKey: 'ih-item' });
    fx.call('update_item', { itemId: item.item.id, patch: { note: 'Neu im Sortiment' } });
    return { workspaceId: fx.workspaceId, itemId: item.item.id };
  },
  // D202: the history reader over a really-changed setting; a pure read.
  settings_history: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 7, idempotencyKey: 'shi-seed' });
    return { workspaceId: fx.workspaceId, key: 'checklists.attention_window_days' };
  },
  // --- G23 (D230): pure reads over a really-customized form and setting ------------------------------
  forms_get: (fx) => {
    fx.call('forms_set', { entityKind: 'item', layout: { hidden: ['stock'] }, idempotencyKey: 'fmg-seed' });
    return { workspaceId: fx.workspaceId, entityKind: 'item' };
  },
  config_export: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 7, idempotencyKey: 'cfe-seed' });
    return { workspaceId: fx.workspaceId };
  },
  config_diff: (fx) => ({
    workspaceId: fx.workspaceId,
    package: { format: 'till.config', formatVersion: 1, layers: { settings: { 'checklists.attention_window_days': 30 } } },
  }),
  // --- G24 K1: the ledger and the resolver over a really-changed setting; pure reads ----------------------
  config_history: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 9, idempotencyKey: 'cfh-seed' });
    return { workspaceId: fx.workspaceId, area: 'settings' };
  },
  config_resolve: (fx) => {
    fx.call('settings_set', { key: 'checklists.attention_window_days', value: 9, idempotencyKey: 'cfrs-seed' });
    return { workspaceId: fx.workspaceId, object: 'settings.checklists.attention_window_days' };
  },

  // --- G00, per-person preferences (D178 point 7): two pure reads over a really-stored value ------
  prefs_list: (fx) => {
    fx.call('prefs_set', { key: 'appearance.density', value: 'kompakt', forPerson: 'studio' });
    return { workspaceId: fx.workspaceId, area: 'appearance', forPerson: 'studio' };
  },
  prefs_get: (fx) => {
    fx.call('prefs_set', { key: 'appearance.theme', value: 'dark', forPerson: 'studio' });
    return { workspaceId: fx.workspaceId, key: 'appearance.theme', forPerson: 'studio' };
  },
  // --- D303 Insights: six pure reads over a book with a Bankkonto, a sale and a payment through it, and a board
  // the person changed (so the stored board, not only the drafted starter, is read).
  insights_board_get: (fx) => {
    insightsWorld(fx, 'ibg');
    return { workspaceId: fx.workspaceId, forPerson: 'studio' };
  },
  insights_chart_data: (fx) => {
    insightsWorld(fx, 'icd');
    return { workspaceId: fx.workspaceId, chartId: 'umsatz', forPerson: 'studio' };
  },
  insights_drill: (fx) => {
    insightsWorld(fx, 'idr');
    return { workspaceId: fx.workspaceId, chartId: 'umsatz', key: '2026-04', forPerson: 'studio' };
  },
  insights_suggestions: (fx) => {
    insightsWorld(fx, 'isu');
    return { workspaceId: fx.workspaceId, role: 'accounting', forPerson: 'studio' };
  },
  insights_ask: (fx) => {
    insightsWorld(fx, 'ias');
    return { workspaceId: fx.workspaceId, question: 'pro Quartal, als Linie', chartId: 'umsatz', forPerson: 'studio' };
  },
  insights_refresh_status: (fx) => {
    insightsWorld(fx, 'irs');
    return { workspaceId: fx.workspaceId, forPerson: 'studio' };
  },
  // --- N02 (D183): the Belegeingang status over a book with a capture waiting; a pure read --------
  belegeingang_status: (fx) => {
    fx.call('capture_document', {
      contentBase64: Buffer.from('%PDF-1.4 Beleg Bürobedarf').toString('base64'),
      mime: 'application/pdf',
      filename: 'beleg.pdf',
      idempotencyKey: 'bgs-seed',
    });
    return { workspaceId: fx.workspaceId };
  },
  // --- N00, the workspace brief and the Hausbuch (D183): two pure reads over really-stored notes ---------
  workspace_brief: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('hausbuch_note_set', { text: 'Spesen immer mit Beleg buchen.', scope: { kind: 'workspace' }, idempotencyKey: 'wbr-seed' });
    return { workspaceId: fx.workspaceId };
  },
  hausbuch_notes: (fx) => {
    fx.call('hausbuch_note_set', { text: 'Lastschrift monatlich, Konto 6500.', scope: { kind: 'counterparty', ref: 'CH93 0076 2011 6238 5295 7' }, idempotencyKey: 'hbn-seed' });
    return { workspaceId: fx.workspaceId, status: 'all' };
  },
  // --- A20, camt reconciliation: the statement list is a pure read over bank_statement/bank_txn ----
  // One import first, so the read answers with a real statement and its open-line count rather than
  // the empty-workspace path; the snapshot proves the read itself writes nothing.
  list_bank_statements: (fx) => {
    const bankAccountId = bankAccount(fx, 'lbs');
    const iban = fx.call('get_bank_account', { bankAccountId }).bankAccount.iban;
    fx.call('import_camt', {
      bankAccountId,
      xml: camtFixtureXml({ statementId: 'LBS-STMT', iban, entryRef: 'LBS-NTRY', amountMinor: 4000, creditDebit: 'DBIT' }),
      idempotencyKey: 'lbs-import',
    });
    return { workspaceId: fx.workspaceId, bankAccountId };
  },
  // --- D178 (A20 §11.3): the CSV preview and the saved mapping, pure reads ------------------------
  // The preview over a file with a preamble and a total row, through a saved mapping, so it answers with
  // a real layout, mapping source and sample (one row skipped); the snapshot proves it writes nothing.
  bank_csv_preview: (fx) => {
    const bankAccountId = bankAccount(fx, 'bcp');
    fx.call('set_bank_csv_mapping', {
      bankAccountId,
      mapping: { columns: { bookingDate: 'Datum', text: 'Text', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      idempotencyKey: 'bcp-map',
    });
    return {
      workspaceId: fx.workspaceId,
      bankAccountId,
      content: 'Konto;Geschäftskonto\n\nDatum;Text;Betrag\n02.03.2026;Kaffeebar;-4.50\n;Total;-4.50\n',
    };
  },
  get_bank_csv_mapping: (fx) => {
    const bankAccountId = bankAccount(fx, 'gbcm');
    fx.call('set_bank_csv_mapping', {
      bankAccountId,
      mapping: { columns: { bookingDate: 'Datum', amount: 'Betrag' }, dateFormat: 'yyyy-mm-dd' },
      idempotencyKey: 'gbcm-map',
    });
    return { workspaceId: fx.workspaceId, bankAccountId };
  },
  // D185: the settlement template over a saved one, so the read answers a real template (defaults filled).
  get_settlement_template: (fx) => {
    fx.call('set_settlement_template', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      clearingAccountId: settlementClearing(fx, 'gst'),
      kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null } },
      idempotencyKey: 'gst-tpl',
    });
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl' };
  },
  // A43 §2: a table read through a saved mapping and a saved template, so the read answers a real document
  // with the VAT split from the template; the snapshot proves it writes nothing.
  settlement_from_table: (fx) => {
    fx.call('set_settlement_template', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      clearingAccountId: settlementClearing(fx, 'sft'),
      kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: 'UST81' }, processing_fee: { action: 'book', accountId: fx.accId('6900'), taxCode: null } },
      idempotencyKey: 'sft-tpl',
    });
    fx.call('set_settlement_table_mapping', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      mapping: { columns: { id: 'Beleg', day: 'Datum', amount: 'Betrag', fee: 'Gebühr' }, dateFormat: 'dd.mm.yyyy', decimalSeparator: ',' },
      headers: ['Beleg', 'Datum', 'Betrag', 'Gebühr'],
      idempotencyKey: 'sft-map',
    });
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl', content: 'Beleg;Datum;Betrag;Gebühr\nB-1;02.03.2026;108,10;3,24\nB-2;03.03.2026;54,05;1,62\n' };
  },
  // A43 §2: a saved table mapping, so the read answers it with its profile file.
  get_settlement_table_mapping: (fx) => {
    fx.call('set_settlement_table_mapping', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      mapping: { columns: { id: 'Beleg', day: 'Datum', amount: 'Betrag' }, dateFormat: 'dd.mm.yyyy' },
      headers: ['Beleg', 'Datum', 'Betrag'],
      idempotencyKey: 'gstm-map',
    });
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl' };
  },
  // D198: a saved source over a pull, so the read answers its watermark and last pull (never the token).
  get_settlement_source: (fx) => {
    seedSettlementFeed(fx, 'gss');
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: 'gss-pull' });
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl' };
  },
  // D198: a bank line of 41.15 coming in the day before the pulled payout's arrival: one match, with the
  // sale and the fee as its composition.
  settlement_payout_for_bank_line: (fx) => {
    seedSettlementFeed(fx, 'spb');
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-03-01', to: '2026-03-31', idempotencyKey: 'spb-pull' });
    const line = importedPartyLine(fx, 'spb', 4115, 'CRDT');
    return { workspaceId: fx.workspaceId, bankTxnId: line.bankTxnId };
  },
  // A42: the Umsatz review over the invented feed, as the Studio person: it fetches and runs the real import
  // rolled back, so the whole-database snapshot proves the dry run leaves nothing, twice.
  settlement_review: (fx) => {
    seedSettlementFeed(fx, 'srv');
    // Only a person reviews the feed (paper critic r2 M1): the Studio seat, as for the D198 person-only verbs.
    fx.deps.actor = 'studio';
    return { workspaceId: fx.workspaceId, system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-02-01', to: '2026-03-31' };
  },
  // D203: the Umsatz figures from the books over a pulled feed (a booked sale and fee) and a manual sale; the
  // whole-database snapshot proves both reads write nothing, twice.
  turnover_summary: (fx) => {
    seedSettlementFeed(fx, 'tsum');
    fx.deps.actor = 'studio';
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-02-01', to: '2026-03-31', idempotencyKey: 'tsum-pull' });
    return { workspaceId: fx.workspaceId, from: '2026-02-01', to: '2026-03-31', compare: 'previous_year' };
  },
  // turnover-2: the bookings behind one part of that figure, the same feed and window.
  turnover_entries: (fx) => {
    seedSettlementFeed(fx, 'tent');
    fx.deps.actor = 'studio';
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-02-01', to: '2026-03-31', idempotencyKey: 'tent-pull' });
    return { workspaceId: fx.workspaceId, from: '2026-02-01', to: '2026-03-31', source: 'settlement:musterplattform:beispielzahl' };
  },
  // turnover-2: the board of the Umsatz page over the same feed: the board, one chart's figures, one sentence read.
  turnover_board_get: (fx) => {
    turnoverBoardWorld(fx, 'tbg');
    return { workspaceId: fx.workspaceId };
  },
  turnover_chart_data: (fx) => {
    turnoverBoardWorld(fx, 'tcd');
    return { workspaceId: fx.workspaceId, chartId: 'umsatz', from: '2026-02-01', to: '2026-03-31', choices: true };
  },
  turnover_ask: (fx) => {
    turnoverBoardWorld(fx, 'tas');
    return { workspaceId: fx.workspaceId, question: 'nach Konto, als Kreis', chartId: 'umsatz' };
  },
  settlement_periods: (fx) => {
    seedSettlementFeed(fx, 'sper');
    fx.deps.actor = 'studio';
    fx.call('pull_settlement', { system: 'Musterplattform', processor: 'Beispielzahl', from: '2026-02-01', to: '2026-03-31', idempotencyKey: 'sper-pull' });
    return { workspaceId: fx.workspaceId, unit: 'month', around: '2026-03-15', before: 2, after: 1 };
  },
  // A43 section 5: the contract check over an invented document with one event that reads and one the
  // reader refuses; the whole-database snapshot proves it writes nothing, twice.
  validate_settlement: (fx) => ({
    workspaceId: fx.workspaceId,
    settlement: {
      schema: 'till-settlement/v1',
      source: { system: 'Musterplattform', processor: 'Beispielzahl' },
      events: [
        { id: 'vs-1', kind: 'sale', day: '2026-03-03', currency: 'CHF', amount: 108.1, net: 100, vat: { amount: 8.1 } },
        { id: 'vs-2', kind: 'sale', day: '2026-02-30', currency: 'CHF', amount: 5, net: 5, vat: null },
      ],
    },
  }),
  // D208 (point 8, security review): the comment to the agent on a rule, the HUMAN seat's step. The fixture
  // seat is the agent (`freshDeps`), and an agent seat is refused `note_human_only` (the agent-seat scenario of
  // set_bank_standard carries no note), so this step switches to the Studio seat, saves a rule with a note, and
  // reads it back: the read answers the note with its author, and the snapshot proves the read writes nothing.
  list_bank_standards: (fx) => {
    fx.deps.actor = 'studio';
    const line = importedPartyLine(fx, 'lbs', 2150, 'DBIT');
    const saved = fx.call('set_bank_standard', { bankTxnId: line.bankTxnId, accountId: fx.accId('6500'), taxCode: null, note: 'Nur Büromaterial.', idempotencyKey: 'lbs-set' });
    const listed = fx.call('list_bank_standards', { scope: 'bank' }).standards.find((r) => r.id === saved.standard.id);
    if (listed?.note !== 'Nur Büromaterial.' || listed?.noteSetBy !== 'studio') {
      throw new Error(`list_bank_standards: the human seat's note did not read back with its author: ${JSON.stringify(listed)}`);
    }
    return { workspaceId: fx.workspaceId, scope: 'bank' };
  },
  // --- A39, the bank inbox --------------------------------------------------------------------------
  // Over a real import with one booked and one open line, so the read answers with a proposal, a
  // decision and the per-account balance line rather than the empty path; the whole-database snapshot
  // proves it writes nothing, twice.
  list_bank_inbox: (fx) => {
    const booked = importedLine(fx, 'lbi', 4000, 'DBIT');
    fx.call('book_bank_line', {
      bankTxnId: booked.bankTxnId,
      target: { kind: 'accounts', legs: [{ accountId: fx.accId('6500'), amountMinor: 4000 }] },
      idempotencyKey: 'lbi-book',
    });
    const iban = fx.call('get_bank_account', { bankAccountId: booked.bankAccountId }).bankAccount.iban;
    fx.call('import_camt', {
      bankAccountId: booked.bankAccountId,
      xml: camtFixtureXml({ statementId: 'LBI-OPEN-STMT', iban, entryRef: 'LBI-OPEN-NTRY', amountMinor: 1200, creditDebit: 'DBIT' }),
      idempotencyKey: 'lbi-open-import',
    });
    // A41.8 (D193): the open line holds a person's assigned QR receipt (Swico tag 32, 8.1 %), so the read runs the
    // receipt reader, the code step and `vatCheck` over a real capture; the snapshot proves it writes nothing.
    fx.deps.actor = 'studio';
    const open = fx.deps.store.db
      .prepare("SELECT id FROM bank_txn WHERE workspace_id = ? AND entry_ref = 'LBI-OPEN-NTRY'")
      .get(fx.workspaceId).id;
    const captureId = seedCapture(fx, 'lbi-rcpt');
    const fileId = fx.deps.store.db.prepare('SELECT document_id FROM captures WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, captureId).document_id;
    fx.call('assign_beleg', { bankTxnId: open, fileIds: [fileId], idempotencyKey: 'lbi-rcpt-assign' });
    return { workspaceId: fx.workspaceId, status: 'all', limit: 10 };
  },
  // --- A36, live bank feed: the static bank directory is a pure read over in-package data ---------
  bank_channel_directory: (fx) => ({ workspaceId: fx.workspaceId, query: 'UBS' }),
  // --- A38, Abgrenzungen und Rückstellungen: the draft reads and the tax helper ------------------
  // Each seeds a draft (or a posted provision with a release) first, so the read answers with real
  // lines and a real open balance rather than the empty-workspace path; the snapshot proves the
  // read itself writes nothing. The tax helper reads a year with revenue and an instalment on 8900,
  // so its ZStB 27/1 figures are non-zero.
  accrual_get: (fx) => {
    const draft = fx.call('accrual_create', accrualDraft(fx, 'acc-get-seed'));
    return { workspaceId: fx.workspaceId, accrualId: draft.accrual.id };
  },
  accrual_list: (fx) => {
    fx.call('accrual_create', accrualDraft(fx, 'acc-list-seed'));
    return { workspaceId: fx.workspaceId, periodEnd: '2026-06-30' };
  },
  provision_get: (fx) => {
    const draft = fx.call('provision_create', provisionDraft(fx, 'prov-get-seed'));
    fx.call('provision_post', { provisionId: draft.provision.id, idempotencyKey: 'prov-get-post' });
    fx.call('provision_release', {
      provisionId: draft.provision.id,
      date: '2026-07-10',
      amountMinor: 100000,
      targetAccount: '6800',
      idempotencyKey: 'prov-get-rel',
    });
    return { workspaceId: fx.workspaceId, provisionId: draft.provision.id };
  },
  provision_list: (fx) => {
    fx.call('provision_create', provisionDraft(fx, 'prov-list-seed'));
    return { workspaceId: fx.workspaceId, status: 'draft' };
  },
  tax_provision_preview: (fx) => {
    fx.call('post_entry', {
      date: '2026-03-15',
      source: 'manual',
      description: 'Beratungshonorar',
      idempotencyKey: 'tax-prev-rev',
      lines: [
        { account: fx.accId('1020'), debit: 90000 },
        { account: fx.accId('3400'), credit: 90000 },
      ],
    });
    fx.call('post_entry', {
      date: '2026-05-02',
      source: 'manual',
      description: 'Provisorische Steuerrechnung',
      idempotencyKey: 'tax-prev-inst',
      lines: [
        { account: fx.accId('8900'), debit: 10000 },
        { account: fx.accId('1020'), credit: 10000 },
      ],
    });
    return { workspaceId: fx.workspaceId, periodEnd: '2026-12-31', rateBp: 2000 };
  },
  // --- M02, the §I sync/publish contract reads (pure over the append-only outbox) ----------------
  // `get_sync_contract` and `sync_stream_status` answer on a fresh workspace (publishing off).
  // `sync_stream_read` enables publishing and posts one entry first, so it reads a real journal.posted
  // event from the stream; the snapshot proves the read itself writes nothing (the enable + post are
  // the scenario's own setup, taken before the snapshot). `sync_artifact_read` is deliberately NOT here:
  // this build produces no artifact.* handles, so it can only answer artifact_not_found, and the read
  // scenarios require a succeeding call. It stays covered by the read-only-honesty rule above.
  get_sync_contract: (fx) => ({ workspaceId: fx.workspaceId }),
  sync_stream_status: (fx) => ({ workspaceId: fx.workspaceId }),
  sync_stream_read: (fx) => {
    fx.call('sync_publish_enable', { idempotencyKey: 'm02-read-enable' });
    fx.call('post_entry', manualPost(fx.accId, 'm02-read-post'));
    return { workspaceId: fx.workspaceId, cursor: { seq: 0 } };
  },

  // --- J02, the inventory movement ledger (pure reads over the append-only ledger) ---------------
  // Each seeds one receipt movement first, so the read runs against real ledger data rather than the
  // empty-workspace path, and the whole-database snapshot proves it mutates nothing.
  inventory_balance: (fx) => {
    const m = movementReadSeed(fx, 'ibal');
    return { workspaceId: fx.workspaceId, itemId: m.itemId, locationId: m.locationId };
  },
  inventory_movement_list: (fx) => {
    const m = movementReadSeed(fx, 'ilst');
    return { workspaceId: fx.workspaceId, itemId: m.itemId };
  },
  inventory_movement_get: (fx) => {
    const m = movementReadSeed(fx, 'iget');
    return { workspaceId: fx.workspaceId, movementId: m.movementId };
  },
  inventory_get_config: (fx) => {
    fx.call('inventory_set_config', { allowNegativeStock: false, idempotencyKey: 'igc-seed' });
    return { workspaceId: fx.workspaceId };
  },

  // --- J04, the three cycle-count / stocktake reads (pure over the session snapshot) --------------
  // Each seeds a real movement then opens a session (and counts a line for the report), so the read
  // runs against a real frozen snapshot rather than the empty path, and the whole-database snapshot
  // proves that reading a variance report / session writes nothing.
  inventory_stocktake_report: (fx) => {
    const m = movementReadSeed(fx, 'istr');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'istr-sess' });
    fx.call('inventory_stocktake_count', {
      sessionId: s.session.id,
      lines: [{ itemId: m.itemId, locationId: m.locationId, countedQty: 12 }],
      idempotencyKey: 'istr-cnt',
    });
    return { workspaceId: fx.workspaceId, sessionId: s.session.id };
  },
  inventory_stocktake_get: (fx) => {
    movementReadSeed(fx, 'istg');
    const s = fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'istg-sess' });
    return { workspaceId: fx.workspaceId, sessionId: s.session.id };
  },
  inventory_stocktake_list: (fx) => {
    movementReadSeed(fx, 'istl');
    fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'istl-sess' });
    return { workspaceId: fx.workspaceId };
  },

  // --- J05, the reason catalog + adjustment reads (pure over the reason master + adjustment linkage) -
  // Each seeds a real reason code (and, for the adjustment reads, a real movement + a posted adjustment
  // through inventory_adjust) so the read runs against real data, and the whole-database snapshot is
  // what proves listing / aggregating adjustments writes nothing.
  inventory_reason_list: (fx) => {
    fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'irl-seed' });
    return { workspaceId: fx.workspaceId, activeOnly: true };
  },
  inventory_reason_get: (fx) => {
    const r = fx.call('inventory_reason_create', { code: 'BESCHAED', name: 'Beschaedigung', category: 'damage', idempotencyKey: 'irg-seed' });
    return { workspaceId: fx.workspaceId, id: r.reason.id };
  },
  inventory_adjust_list: (fx) => {
    const m = movementReadSeed(fx, 'ial');
    const r = fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'ial-rsn' });
    fx.call('inventory_adjust', {
      itemId: m.itemId,
      locationId: m.locationId,
      qtyDelta: -1,
      reasonCodeId: r.reason.id,
      effectiveDate: '2026-03-05',
      idempotencyKey: 'ial-adj',
    });
    return { workspaceId: fx.workspaceId };
  },
  inventory_adjust_analysis: (fx) => {
    const m = movementReadSeed(fx, 'iaa');
    const r = fx.call('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage', idempotencyKey: 'iaa-rsn' });
    fx.call('inventory_adjust', {
      itemId: m.itemId,
      locationId: m.locationId,
      qtyDelta: -2,
      reasonCodeId: r.reason.id,
      unitCostMinor: 1500,
      effectiveDate: '2026-03-06',
      idempotencyKey: 'iaa-adj',
    });
    return { workspaceId: fx.workspaceId, fromDate: '2026-01-01', toDate: '2026-12-31', groupBy: ['reason', 'category'] };
  },

  // --- J03, the four valuation reads (pure derivations over the same ledger) ----------------------
  // Each seeds a real receipt first, so the read values something rather than answering on an empty
  // workspace, and the whole-database snapshot is what proves that valuing inventory writes nothing.
  inventory_valuation_preview: (fx) => {
    const m = movementReadSeed(fx, 'ivp');
    return { workspaceId: fx.workspaceId, itemIds: [m.itemId], asOf: '2026-12-31' };
  },
  inventory_valuation_methods: (fx) => {
    fx.call('inventory_valuation_set_default', {
      method: 'fifo',
      effectiveFrom: '2026-01-01',
      idempotencyKey: 'ivm-seed',
    });
    return { workspaceId: fx.workspaceId };
  },
  inventory_valuation_layers: (fx) => {
    const m = movementReadSeed(fx, 'ivl');
    return { workspaceId: fx.workspaceId, itemId: m.itemId };
  },
  inventory_valuation_method_history: (fx) => {
    fx.call('inventory_valuation_set_default', {
      method: 'fifo',
      effectiveFrom: '2026-01-01',
      reason: 'Stetigkeitsnachweis',
      idempotencyKey: 'ivmh-seed',
    });
    return { workspaceId: fx.workspaceId };
  },

  // --- I05, supplier performance ----------------------------------------------------------------
  // Five PURE READS over the live I02 receipts and the D02 po_match trail. Each seeds a real vendor
  // contact so the tenant lookup resolves (a supplier is FOUND, not an empty-workspace short-circuit),
  // and runs the verb over that supplier's window. The window is empty of activity, which is a
  // spec-required state (empty period -> empty-state, ok:true), and the whole-database snapshot is what
  // proves a scorecard mutates nothing. Deep metric correctness over seeded PO/receipt/match fixtures
  // lives in `test/procurement/supplier-performance.test.mjs`, not in this floor.
  supplier_scorecard_get: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Muster', idempotencyKey: 'i05-sc-ct' });
    return { workspaceId: fx.workspaceId, supplierId: c.contact.id };
  },
  supplier_performance_rank: (fx) => {
    fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Rang', idempotencyKey: 'i05-rk-ct' });
    return { workspaceId: fx.workspaceId, metric: 'overall_score' };
  },
  supplier_performance_trend: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Trend', idempotencyKey: 'i05-tr-ct' });
    return { workspaceId: fx.workspaceId, supplierId: c.contact.id, metric: 'otif_pct', periods: 3 };
  },
  supplier_performance_explain: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Erklärung', idempotencyKey: 'i05-ex-ct' });
    return { workspaceId: fx.workspaceId, supplierId: c.contact.id, metric: 'otif_pct' };
  },
  supplier_performance_alerts: (fx) => {
    fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Warnung', idempotencyKey: 'i05-al-ct' });
    return { workspaceId: fx.workspaceId };
  },

  // --- I06, procurement analytics & agent tools -------------------------------------------------
  // Ten PURE READS over the live I00-I05 + D02 documents. Nine run on the empty-workspace happy path
  // (a spec-required state: empty period -> zero totals, ok:true), which is exactly the read whose
  // "writes nothing" claim the whole-database snapshot proves. `procurement_po_history` needs a real
  // PO to resolve, so it seeds one via `amendablePo` and reads its just-created timeline. Deep money
  // correctness over seeded PO/receipt/match fixtures lives in `test/procurement/i06-analytics.test.mjs`.
  procurement_open_commitments: (fx) => ({ workspaceId: fx.workspaceId }),
  procurement_match_status: (fx) => ({ workspaceId: fx.workspaceId }),
  procurement_spend_summary: (fx) => ({ workspaceId: fx.workspaceId, group_by: 'supplier', from_date: '2026-01-01', to_date: '2026-12-31' }),
  procurement_supplier_scorecard: (fx) => ({ workspaceId: fx.workspaceId }),
  procurement_requisition_pipeline: (fx) => ({ workspaceId: fx.workspaceId }),
  procurement_grir_clearing: (fx) => ({ workspaceId: fx.workspaceId }),
  procurement_landed_cost_variance: (fx) => ({ workspaceId: fx.workspaceId, from_date: '2026-01-01', to_date: '2026-12-31' }),
  procurement_po_cycle: (fx) => ({ workspaceId: fx.workspaceId, from_date: '2026-01-01', to_date: '2026-12-31' }),
  procurement_anomalies: (fx) => ({ workspaceId: fx.workspaceId, since: '2026-01-01' }),
  procurement_po_history: (fx) => {
    const po = amendablePo(fx, 'i06-hist');
    return { workspaceId: fx.workspaceId, po_id: po.poId };
  },

  // --- J07, inventory agent tools & alerts (ten PURE READS over the live J00-J06 cluster) ---------
  // Each seeds a real receipt movement first (movementReadSeed), so the read runs against real ledger
  // data rather than the empty-workspace path, and the whole-database snapshot proves that surfacing
  // stock position, alerts, drift, history, traces and reorder candidates mutates NOT ONE row (P5,
  // §H-STOCK-AUDIT). Deep aggregation / alert correctness lives in `test/inventory/agent.test.mjs`.
  inventory_stock_position: (fx) => {
    movementReadSeed(fx, 'j07sp');
    return { workspaceId: fx.workspaceId, include_valuation: true };
  },
  inventory_low_stock: (fx) => {
    movementReadSeed(fx, 'j07ls');
    return { workspaceId: fx.workspaceId };
  },
  inventory_valuation_status: (fx) => {
    movementReadSeed(fx, 'j07vs');
    return { workspaceId: fx.workspaceId };
  },
  inventory_movement_history: (fx) => {
    const m = movementReadSeed(fx, 'j07mh');
    return { workspaceId: fx.workspaceId, item_id: m.itemId };
  },
  inventory_anomalies: (fx) => {
    movementReadSeed(fx, 'j07an');
    return { workspaceId: fx.workspaceId };
  },
  inventory_cycle_count_status: (fx) => {
    movementReadSeed(fx, 'j07cc');
    fx.call('inventory_stocktake_create', { freezeAt: '2026-04-01', idempotencyKey: 'j07cc-sess' });
    return { workspaceId: fx.workspaceId };
  },
  inventory_lot_trace: (fx) => {
    movementReadSeed(fx, 'j07lt');
    return { workspaceId: fx.workspaceId, lot_code: 'NO-SUCH-LOT' };
  },
  inventory_slow_movers: (fx) => {
    movementReadSeed(fx, 'j07sm');
    return { workspaceId: fx.workspaceId };
  },
  inventory_alerts: (fx) => {
    movementReadSeed(fx, 'j07al');
    return { workspaceId: fx.workspaceId };
  },
  inventory_reorder_candidates: (fx) => {
    movementReadSeed(fx, 'j07rc');
    return { workspaceId: fx.workspaceId };
  },

  // --- G05, document templates ------------------------------------------------------------------
  // `preview_document_template` is the read that RENDERS: on a workspace with no document of the
  // template's kind it renders the synthetic MUSTER sample, and the whole-database snapshot is what
  // proves the render (and the resolution behind it) mutates nothing, which is the freeze design's
  // own constraint (freeze rides issue writes precisely so this read can stay a read).
  list_document_templates: (fx) => {
    fx.call('create_document_template', { documentKind: 'invoice', name: 'Listenprobe', idempotencyKey: 'ldt-c' });
    return { workspaceId: fx.workspaceId };
  },
  get_document_template: (fx) => {
    const created = fx.call('create_document_template', {
      documentKind: 'credit_note',
      name: 'Leseprobe',
      idempotencyKey: 'gdt-c',
    });
    return { workspaceId: fx.workspaceId, templateId: created.template.templateId };
  },
  preview_document_template: (fx) => {
    const created = fx.call('create_document_template', {
      documentKind: 'invoice',
      name: 'Vorschauprobe',
      footerI18n: { 'de-CH': 'Muster-Fusszeile' },
      idempotencyKey: 'pdt-c',
    });
    return { workspaceId: fx.workspaceId, templateId: created.template.templateId };
  },

  // --- G05 §10, dispatch texts and the send log --------------------------------------------------
  // `dispatch_preview` is the read that RESOLVES: against a saved text (written first, so the
  // resolution path over a real row is exercised) and the MUSTER sample values, and the snapshot is
  // what proves the resolution mutates nothing. `list_dispatches` is driven on a REAL log row: a
  // `quotes_send` completes its designed artifact-only path first, so the read lists an
  // `artifact_created` row rather than an empty table.
  dispatch_preview: (fx) => {
    fx.call('dispatch_text_upsert', {
      documentKind: 'invoice',
      locale: 'de-CH',
      subject: 'Rechnung {{invoice_number}}',
      body: 'Guten Tag {{contact_name}}, total {{amount_total}}.',
    });
    return { workspaceId: fx.workspaceId, documentKind: 'invoice' };
  },
  list_dispatches: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Protokoll AG', idempotencyKey: 'ld-seed' });
    const q = fx.call('quotes_create', {
      contactId: c.contact.id,
      validUntil: '2027-01-31',
      lines: [{ description: 'Leistung', unitPriceMinor: 20000 }],
      idempotencyKey: 'ld-quote',
    });
    fx.call('quotes_send', { quoteId: q.document.id, idempotencyKey: 'ld-send' });
    return { workspaceId: fx.workspaceId };
  },

  // --- G06, notifications & inbox ---------------------------------------------------------------
  // Both reads are driven on REAL delivered data: the queue read proves the self-scoped list plus
  // its live unreadCount over a row the OP8 action target really wrote, and the preferences read
  // proves the synthesised wildcard defaults arrive alongside a stored override rather than an
  // empty screen (US-G06.3 Empty).
  notifications_list: (fx) => {
    fx.call('notifications_deliver', {
      userId: 'agent',
      event: 'task.due',
      summaryI18nKey: 'notifications.summary.task_due',
      idempotencyKey: 'ntfl-seed',
    });
    return { workspaceId: fx.workspaceId, userId: 'agent' };
  },
  notifications_list_preferences: (fx) => {
    fx.call('notifications_set_preference', {
      userId: 'agent',
      event: 'task.due',
      channel: 'push',
      enabled: false,
      idempotencyKey: 'ntflp-seed',
    });
    return { workspaceId: fx.workspaceId, userId: 'agent' };
  },

  // --- E05, voice profile + OP6 local runtime ---------------------------------------------------
  // The five reads are the whole voice read surface, and the happy path is worth driving for the
  // OP6 reason: `voice_retrieve` reads exemplar BODIES on demand out of a real on-disk store, and
  // the whole-database snapshot is what PROVES it is a pure read (the spec's own purge-on-retrieve
  // idea was reconciled away for exactly this rule). The registry stub is process state, not a row.
  runtime_status: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    return { workspaceId: fx.workspaceId };
  },
  runtime_catalog: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    return { workspaceId: fx.workspaceId };
  },
  voice_profiles_list: (fx) => ({ workspaceId: fx.workspaceId }),
  voice_profile_get: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = scenarioTmp('vpg-');
    makeMaildirStore(root, outboundCorpus(21));
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'vpg-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'vpg-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'vpg-sel' });
    const built = fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'vpg-b' });
    return { workspaceId: fx.workspaceId, profileId: built.profileId };
  },
  voice_retrieve: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = scenarioTmp('vrt-');
    makeMaildirStore(root, outboundCorpus(21));
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'vrt-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'vrt-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'vrt-sel' });
    const built = fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'vrt-b' });
    return { workspaceId: fx.workspaceId, profileId: built.profileId, queryText: 'Können wir den Termin verschieben?', k: 3 };
  },

  // --- E06, draft runs (real data: a generated draft, its body read on demand from the store) ----
  draft_list: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = seedVoiceMailStore('dls');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'dls-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'dls-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'dls-sel' });
    fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'dls-b' });
    const threads = fx.call('mail_threads_list', { bucket: 'needs_reply' });
    fx.call('draft_generate', { threadId: threads.items[0].id, idempotencyKey: 'dls-g' });
    return { workspaceId: fx.workspaceId, threadId: threads.items[0].id };
  },

  // --- E07, the offline proof (OP6). THE ONE BLESSED READ-VERB WRITER (D96) --------------------
  // `egress_self_test` STAYS a read verb: the offline proof is a trust feature every role including
  // a viewer must be able to run, so it gates on `egress.read` and nothing narrower (spec §5). To
  // prove the local-first claim it runs the REAL E04 -> E05 -> E06 loop under the hard egress probe,
  // which PERSISTS a local draft (draft_run + mail_draft). On an empty workspace it returns
  // `needs_setup` and stays inert, which is the ONLY reason the "no read writes on real data" rule
  // passed for it before D96: no scenario drove it against a set-up workspace. This scenario removes
  // that silence, and `READ_WRITE_CARVEOUTS` below bounds what the rule then tolerates to EXACTLY the
  // two local-draft tables. The setup mirrors E06's `draft_list`: a registered stub runtime, an
  // on-disk Maildir with a needs-reply inbound thread, and a built voice profile, so all four
  // prerequisites (mail_store, voice_profile, local_runtime, draftable_thread) exist and the loop
  // actually runs rather than short-circuiting on `needs_setup`.
  egress_self_test: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const root = seedVoiceMailStore('est');
    const account = fx.call('mail_connect', { adapter: 'thunderbird', storePath: root, address: 'praxis@example.ch', idempotencyKey: 'est-c' });
    fx.call('mail_reindex', { accountId: account.accountId, idempotencyKey: 'est-r' });
    fx.call('runtime_select', { modelRef: 'stub-4b-q4', source: 'catalog', idempotencyKey: 'est-sel' });
    fx.call('voice_build', { accountId: account.accountId, idempotencyKey: 'est-b' });
    return { workspaceId: fx.workspaceId };
  },

  // --- F01, report builder ---------------------------------------------------------------------
  // The reads answer over the always-present `contacts` source with no ledger seeded, so a NIL
  // workspace exercises each. `reports_runs` needs a saved report to name; the others do not.
  reports_sources: (fx) => ({ workspaceId: fx.workspaceId }),
  reports_list: (fx) => ({ workspaceId: fx.workspaceId }),
  reports_preview: (fx) => ({ workspaceId: fx.workspaceId, source: 'contacts', columns: ['name', 'email'] }),
  reports_history: (fx) => {
    const r = fx.call('reports_save', { name: 'Verlauf', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-hist-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id };
  },
  reports_runs: (fx) => {
    const r = fx.call('reports_save', { name: 'Verlauf', source: 'contacts', columns: ['name'], idempotencyKey: 'f01-runs-save' });
    return { workspaceId: fx.workspaceId, reportId: r.report.id };
  },

  // --- F03, vendor portal (the three scoped reads) ---------------------------------------------
  // Each is workspace-scoped and reads only. The grants list answers over an empty portal; the two
  // scoped reads take the OPERATOR preview path (an explicit vendor contactId, no token) and answer
  // an empty list, which is exactly what proves "a read verb CHANGED nothing" on real data. The
  // token path and the cross-contact isolation fuzz live in test/portal/vendor-portal.test.mjs.
  vendor_portal_grants_list: (fx) => ({ workspaceId: fx.workspaceId }),
  vendor_portal_pos: (fx) => {
    const v = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Read AG', idempotencyKey: 'vpp-vendor' });
    return { workspaceId: fx.workspaceId, contactId: v.contact.id };
  },
  vendor_portal_remittances: (fx) => {
    const v = fx.call('create_contact', { partyRole: 'vendor', name: 'Lieferant Rem AG', idempotencyKey: 'vprem-vendor' });
    return { workspaceId: fx.workspaceId, contactId: v.contact.id };
  },

  // --- A05, the Bewilligungsverlauf (F11) --------------------------------------------------------
  // Worth driving for the same reason the export below is: under the Saldo method no rate is ever
  // stamped on a journal line, so this history is the ONLY evidence of what a filed period was
  // computed with. A read that answered `{ generations: [] }` over the wire while the engine held two
  // approvals would take that evidence away silently, and the rule that never reaches a happy path
  // would not notice. The fixture records a real approval so the row has something to lose.
  vat_saldo_generations: (fx) => {
    fx.call('vat_configure', {
      method: 'saldo',
      timing: 'soll',
      registered: true,
      saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
      saldoActivities: [
        { activityId: 'restauration', name: 'Restauration', rateBp: 620, accounts: ['3200'] },
        { activityId: 'ablieferung', name: 'Ablieferung', rateBp: 370, accounts: ['3000'] },
      ],
      idempotencyKey: 'vsg-seed',
    });
    return { workspaceId: fx.workspaceId };
  },

  // --- A07, the eCH-0217 export ------------------------------------------------------------------
  // The verb PRODUCES A FILE, which is the one read in the registry where "it changed nothing" is
  // not a formality: a person signs for the figures in that file and uploads it to the ESTV. The
  // gate's second claim matters just as much here, that two calls answer identically, because
  // `generationTime` is a timestamp inside the document: taken from the wall clock instead of the
  // injected one it would make every export a different file, and this row would go red.
  //
  // A workspace with no postings exports a valid NIL return, so the fixture needs only the two
  // things eCH-0217 cannot be built without: an MWST method, and the UID.
  vat_export_ech0217: (fx) => {
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    // A UID that passes its mod-11 check digit. This was `CHE-116.281.277`, which is not a UID the
    // ESTV could ever have issued: the export now validates the check digit (weights 5,4,3,2,7,6,5,4)
    // rather than only the eCH-0108 shape pattern, because a transposed digit used to be schema-valid
    // and fail at the portal under MWST-0009.
    fx.call('update_company_profile', { uid: 'CHE-116.281.271' });
    return { workspaceId: fx.workspaceId, periodStart: '2026-04-01', periodEnd: '2026-06-30' };
  },

  // A07 US-A07.14: the bookings behind that file, over a book that holds none in the period, so the
  // table is its heading. `test/vat/bookings-table.test.mjs` holds the footing on real bookings.
  vat_bookings_export: (fx) => {
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    return { workspaceId: fx.workspaceId, periodStart: '2026-04-01', periodEnd: '2026-06-30' };
  },

  // A05 US-A05.7: an invented day and rate over a book with one open offer (`test/vat/rate-change.test.mjs` holds the sorting).
  vat_rate_change: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Satz AG', idempotencyKey: 'vrc-contact' });
    fx.call('create_document', { type: 'quote', contactId: c.contact.id, lines: [{ description: 'Beratung', unitPriceMinor: 20000, taxCode: 'UST81' }], idempotencyKey: 'vrc-quote' });
    return { workspaceId: fx.workspaceId, effectiveFrom: '2030-01-01', normalBp: 850, reducedBp: 260, accommodationBp: 380, limit: 50 };
  },

  // --- A19, the opening-balance preview (owner decision D43/B2) ---------------------------------
  // The verb exists so the base-currency figure an operator sees BEFORE Buchen is the figure the
  // posting then writes, and Buchen posts an immutable entry whose only correction is a reversing
  // entry. So "it changed nothing" is not a formality here: it is the verb's contract. The fixture
  // creates 9100 first for the same reason `set_bank_opening_balance`'s scenario does, since without
  // it the verb correctly answers `needs_account` and the call under test never succeeds.
  //
  // `test/banking/bank-opening-preview.test.mjs` holds the claim this cannot: that the previewed
  // base amount EQUALS the base amount the posting writes. This row holds the two claims that belong
  // to the wire, that it succeeds over the registry and that it moves nothing.
  preview_bank_opening_balance: (fx) => {
    openingBalanceAccount(fx, 'pbob');
    return {
      workspaceId: fx.workspaceId,
      bankAccountId: bankAccount(fx, 'pbob'),
      amountMinor: 1250000,
      currency: 'CHF',
      date: '2026-01-01',
    };
  },

  // --- A04, the opening-balance step (02.12.2026): the post's plan and the balance-list reader ------
  // `preview_opening_balances` runs the post's own checks and shows the one entry, so "it changed
  // nothing" is its contract. Driven twice: once on a set that ties out, and once on a set with a
  // difference booked to 9100, which resolves the clarification account and builds the extra line.
  // `test/opening/opening-step.test.mjs` holds what the wire cannot: that the previewed lines EQUAL the
  // posted legs.
  // With a draft in the book, so the read builds the lines, the check and the account list; a second day asks for the
  // list with income and expense.
  get_opening_draft: (fx) => {
    fx.call('save_opening_draft', { lines: [{ account: '1020', debitMinor: 1250000 }], idempotencyKey: 'god-seed' });
    return [{ workspaceId: fx.workspaceId }, { workspaceId: fx.workspaceId, asOf: '2026-07-01' }];
  },
  preview_opening_balances: (fx) => {
    openingBalanceAccount(fx, 'pob');
    const lines = [
      { account: fx.accId('1020'), debitMinor: 1250000 },
      { account: fx.accId('2800'), creditMinor: 1250000 },
    ];
    return [
      { workspaceId: fx.workspaceId, lines, asOf: '2026-01-01', reference: 'Inventar per 01.01.2026' },
      {
        workspaceId: fx.workspaceId,
        lines: [...lines, { account: fx.accId('1100'), debitMinor: 5000 }],
        asOf: '2026-01-01',
        differenceAccount: '9100',
      },
    ];
  },
  // The file reader stores nothing (the bytes arrive in the call and leave with the answer), and that is
  // what the snapshot holds. Both shapes: a signed Saldenliste as text, and the same list as base64.
  read_opening_import_file: (fx) => {
    const csv = "Konto;Bezeichnung;Saldo\n1020;Bank;12'500.00\n2800;Eigenkapital;-12'500.00\n";
    return [
      { workspaceId: fx.workspaceId, content: csv },
      { workspaceId: fx.workspaceId, contentBase64: Buffer.from(csv, 'utf8').toString('base64') },
    ];
  },

  // --- D00, the effective-price resolver (the capability's agent-primary read) --------------------
  // This is the read a downstream document line calls to learn what to charge, and the answer is then
  // SNAPSHOTTED onto that line and issued as an invoice. So a wrong answer here is undetectable
  // downstream: there is no later step that re-derives the price and disagrees.
  //
  // The standing read rule cannot reach it. It calls every read with `'no_such_id'` in the required
  // fields, which `resolvePrice` correctly answers `not_found` to, and then with the tenant alone,
  // which fails the same way because `itemId` is required. Neither call ever gets as far as comparing
  // a `valid_from`, so every date defect the remediation just fixed lived entirely inside the part of
  // the verb no gate had ever executed over the wire.
  //
  // The fixture is therefore the case that matters and not the degenerate one: a contact-scoped list
  // holding a price that is genuinely in force at `at`, so the row asserts the CONTACT tier answers
  // rather than the base price silently standing in for it. `at` is explicit, because the point is
  // the comparison and not what today happens to be.
  // D00 US-D00.9 (Artikel U1): the per-item figures over an item that exists, for one item and a period.
  item_sales_summary: (fx) => {
    const item = fx.call('create_item', { name: 'Leuchte Aare', defaultUnitPriceMinor: 148000, idempotencyKey: 'iss-item' });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, period: 'all', asOf: '2026-07-16' };
  },
  price_resolve: (fx) => {
    const contact = fx.call('create_contact', { partyRole: 'customer', name: 'Preis AG', idempotencyKey: 'pr-contact' });
    const item = fx.call('create_item', { name: 'Widget', defaultUnitPriceMinor: 5000, idempotencyKey: 'pr-item' });
    const list = fx.call('price_lists_upsert', {
      name: 'Preis AG',
      contactId: contact.contact.id,
      idempotencyKey: 'pr-list',
    });
    fx.call('price_lists_set_price', {
      priceListId: list.priceList.id,
      itemId: item.item.id,
      priceMinor: 4200,
      validFrom: '2026-01-01',
      idempotencyKey: 'pr-price',
    });
    return { workspaceId: fx.workspaceId, itemId: item.item.id, contactId: contact.contact.id, at: '2026-06-30' };
  },

  // D04.1: the steps of a stored order line. The line is real, so the whole read path runs (the line, its day, the
  // resolver with its trail, the prices that did not count) under the whole-database snapshot: explaining moves nothing.
  price_explain: (fx) => {
    const contact = fx.call('create_contact', { partyRole: 'customer', name: 'Muster Preis AG', idempotencyKey: 'pe-contact' });
    const item = fx.call('create_item', { name: 'Kabel', defaultUnitPriceMinor: 5000, idempotencyKey: 'pe-item' });
    const list = fx.call('price_lists_upsert', { name: 'Muster Preis AG', contactId: contact.contact.id, idempotencyKey: 'pe-list' });
    fx.call('price_lists_set_price', { priceListId: list.priceList.id, itemId: item.item.id, priceMinor: 4200, validFrom: '2026-01-01', idempotencyKey: 'pe-price' });
    const order = fx.call('sales_order_create', {
      contactId: contact.contact.id,
      lines: [{ itemId: item.item.id, quantityMilli: 1000 }],
      idempotencyKey: 'pe-order',
    });
    return { workspaceId: fx.workspaceId, lineId: order.lines[0].id };
  },
  // D04.6: a list row and the item's own price as rules, and one price for the customer and one for nobody.
  price_rules_list: (fx) => ({ workspaceId: fx.workspaceId, itemId: listPriceWorld(fx, 'prl').itemId }),
  price_rules_get: (fx) => ({ workspaceId: fx.workspaceId, id: priceRuleWorld(fx, 'prg').id }),
  price_sheet: (fx) => {
    const { itemId, contactId } = listPriceWorld(fx, 'psh');
    return { workspaceId: fx.workspaceId, items: [itemId], columns: [{ contactId }, {}] };
  },

  // --- E00, the integrity-verified read path (OR 958f Abs. 3, GeBüV Art. 6) ----------------------
  // The read whose happy path IS the statutory duty. `files_get_content` re-hashes the stored bytes and
  // compares them against the stored `sha256` before it answers, so the case that matters is the one
  // where a file really exists and really matches: the standing read rule only ever reaches the
  // `not_found` branch, where nothing is hashed and nothing is returned.
  //
  // The second claim the gate makes here is the one worth having. This verb is the only read in the
  // registry that returns the BYTES of a business record, and it is therefore the read most likely to
  // be tempted into writing something: an access log, a "last opened" stamp, a cached hash. Any of
  // those would leave every business table identical and still make this not a read, and the
  // whole-database snapshot including `audit_log` is what would catch it.
  files_get_content: (fx) => {
    const created = fx.call('files_upload', {
      title: 'Kontoauszug Januar',
      filename: 'auszug-2026-01.pdf',
      mime: 'application/pdf',
      contentBase64: Buffer.from('%PDF-1.4 Kontoauszug Januar 2026').toString('base64'),
      idempotencyKey: 'fgc-seed',
    });
    return { workspaceId: fx.workspaceId, fileId: created.file.id };
  },

  // --- A25, the two filing exports whose file a person relies on ---------------------------------
  // Both are the `vat_export_ech0217` argument one capability over: the verb PRODUCES A FILE that
  // leaves the workspace (to the tax authority's working papers, to the annual accounts), so "it
  // succeeds on real data, answers identically twice, and moves nothing" is the verb's contract
  // rather than a formality. Neither embeds a timestamp, which is what makes the identical-answer
  // half hold by construction rather than by the fixture's pinned clock. D190 drives every form the
  // journal takes: the period, a range that is not one (it writes a scope record), and a filtered
  // extract over a range, so the account lookup and the filter clauses are held to the same rules.
  // `export_statements` gets a row for the range alone (D190), the one input it now resolves itself;
  // the figures are still two calls into A08's own `exportStatement`, which A08's suites cover.
  export_journal: (fx) => {
    fx.call('post_entry', manualPost(fx.accId, 'xj-seed'));
    return [
      { workspaceId: fx.workspaceId, period: '2026-03', format: 'csv' },
      { workspaceId: fx.workspaceId, from: '2026-02-15', to: '2026-03-20', format: 'csv' },
      { workspaceId: fx.workspaceId, from: '2026-02-15', to: '2026-03-20', account: '6500', source: 'manual', status: 'posted' },
    ];
  },

  export_statements: (fx) => {
    fx.call('post_entry', manualPost(fx.accId, 'xs-seed'));
    return { workspaceId: fx.workspaceId, from: '2026-02-15', to: '2026-03-20', format: 'csv' };
  },

  export_vat: (fx) => {
    fx.call('vat_seed_defaults', {});
    fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    fx.call('post_entry', manualPost(fx.accId, 'xv-seed'));
    return { workspaceId: fx.workspaceId, period: '2026-03', format: 'csv' };
  },

  // --- B03, job costing / project P&L ------------------------------------------------------------
  // The whole capability is four reads (pure P5), so this opt-in IS its conformance story: each
  // scenario seeds a real project with approved time through the real verbs (the B02 shape), and
  // the gate proves the card, the portfolio, the budget comparison and the drilldown succeed on
  // real data, answer identically twice, and move not one row. `costingSeed` bills and posts the
  // time invoice so the revenue side is exercised, not just the cost side.
  costing_project_pl: (fx) => {
    const s = costingSeed(fx, 'cpl');
    return { workspaceId: fx.workspaceId, projectId: s.projectId };
  },

  costing_pl_list: (fx) => {
    costingSeed(fx, 'cll');
    return { workspaceId: fx.workspaceId };
  },

  costing_budget_vs_actual: (fx) => {
    const s = costingSeed(fx, 'cba');
    return { workspaceId: fx.workspaceId, projectId: s.projectId };
  },

  costing_drilldown: (fx) => {
    const s = costingSeed(fx, 'cdd');
    return { workspaceId: fx.workspaceId, projectId: s.projectId, component: 'time' };
  },

  // D239 (area 09): the hours report (by person, with capacity), the reached budget thresholds over a project
  // past its alert share, the cap check and the capacity list, each over the costing world; pure SELECTs.
  costing_time_report: (fx) => {
    costingSeed(fx, 'ctr');
    return [
      { workspaceId: fx.workspaceId, from: '2026-07-01', to: '2026-07-31', groupBy: 'person', withCapacity: true },
      { workspaceId: fx.workspaceId, from: '2026-07-01', to: '2026-07-31', groupBy: 'customer' },
    ];
  },

  costing_budget_alerts: (fx) => {
    const s = costingSeed(fx, 'cbal');
    fx.call('costing_budget_plan_set', { projectId: s.projectId, alertBp: 100, idempotencyKey: 'cbal-plan' });
    return { workspaceId: fx.workspaceId, asOf: '2026-07-31' };
  },

  costing_budget_cap_check: (fx) => {
    const s = costingSeed(fx, 'cbcc');
    fx.call('costing_budget_plan_set', { projectId: s.projectId, cap: 'warn', idempotencyKey: 'cbcc-plan' });
    return { workspaceId: fx.workspaceId, projectId: s.projectId, addMinutes: 3000 };
  },

  costing_capacity_list: (fx) => {
    costingSeed(fx, 'ccl');
    fx.call('costing_capacity_set', { userId: 'user-g', weeklyHours: 33.6, idempotencyKey: 'ccl-cap' });
    return { workspaceId: fx.workspaceId };
  },

  // --- F00, dashboards & KPIs --------------------------------------------------------------------
  // The whole capability is two reads (pure P5), so this opt-in IS its conformance story, the B03
  // reasoning one capability over. `costingSeed` gives the wall real figures on four tiles at once
  // (revenue and AR from the posted time invoice, utilisation from the logged minutes, margin from
  // the project), so the gate proves the composition succeeds on real data, answers identically
  // twice (the injected clock pins A17's today and the MWST period), and moves not one row, which
  // for a verb that fans out into seven source engines is exactly the claim worth buying.
  dashboard_overview: (fx) => {
    costingSeed(fx, 'dov');
    return { workspaceId: fx.workspaceId, from: '2026-01-01', to: '2026-12-31' };
  },

  dashboard_tile: (fx) => {
    costingSeed(fx, 'dtl');
    return { workspaceId: fx.workspaceId, tile: 'ar_aging', from: '2026-01-01', to: '2026-12-31' };
  },

  // D211: the area figures over the costing world (an issued invoice, logged time, a project), for the
  // three areas that world gives a figure: Verkauf (the open items), Projekte (margin, utilisation) and
  // Buchhaltung (the result, the MWST). Driven between one snapshot and the next, so the fan-out into
  // tiles, queues and COUNT helpers is proven to move not one row.
  area_figures: (fx) => {
    costingSeed(fx, 'afg');
    return [
      { workspaceId: fx.workspaceId, area: 'sales', asOf: '2026-07-16' },
      { workspaceId: fx.workspaceId, area: 'projects', asOf: '2026-07-16' },
      { workspaceId: fx.workspaceId, area: 'accounting', asOf: '2026-07-16' },
    ];
  },

  // D178 point 13: the charts' series. A real Bankkonto on 1020 and two entries through it (a payment
  // out to 6500, a receipt in from 3200), so both monthly sides and the top expense carry a figure.
  dashboard_series: (fx) => {
    bankAccount(fx, 'dse');
    fx.call('post_entry', {
      date: '2026-03-02',
      description: 'Büromaterial per Bank',
      source: 'manual',
      idempotencyKey: 'dse-out',
      lines: [
        { account: fx.accId('6500'), debit: 12000 },
        { account: fx.accId('1020'), credit: 12000 },
      ],
    });
    fx.call('post_entry', {
      date: '2026-04-10',
      description: 'Barverkauf auf Bank',
      source: 'manual',
      idempotencyKey: 'dse-in',
      lines: [
        { account: fx.accId('1020'), debit: 30000 },
        { account: fx.accId('3200'), credit: 30000 },
      ],
    });
    return { workspaceId: fx.workspaceId, from: '2026-01-01', to: '2026-12-31' };
  },

  // --- G11, the two check reads a Treuhänder relies on -------------------------------------------
  // `migration_get_check` is the record an approval was bound to, and `migration_export_check` is
  // the `export_journal` argument one family over: it PRODUCES the Prüfbericht file that leaves the
  // workspace (to the Treuhänder's working papers), so "succeeds on real data, answers identically
  // twice, moves nothing" is its contract. Neither embeds a timestamp beyond the check's own
  // persisted created_at, so the identical-answer half holds by construction.
  migration_get_check: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mgc', 'opening_balances');
    const checked = fx.call('migration_check_step', { planId, stepId, against: 'testmandant', idempotencyKey: 'mgc-check' });
    return { workspaceId: fx.workspaceId, checkId: checked.checkId };
  },

  migration_export_check: (fx) => {
    const { planId, stepId } = seedG09Step(fx, 'mxc', 'opening_balances');
    const checked = fx.call('migration_check_step', { planId, stepId, against: 'testmandant', idempotencyKey: 'mxc-check' });
    return { workspaceId: fx.workspaceId, checkId: checked.checkId, format: 'json' };
  },

  // --- C03, the whole verb surface (the B03 argument one axis over) ------------------------------
  // A capability that is ONLY reads has no write scenario to carry its happy path, and the standing
  // read rule never reaches one: it fills required fields with 'no_such_id', which these verbs
  // correctly refuse (`invalid_range`, `invalid_period`) or, worse for coverage, cannot even be
  // steered into the interesting branches with (an empty workspace answers a legitimate zero
  // forecast). The fixture seeds an open deal, a won deal and a sent deal-less quote, so every
  // component has something to lose; the whole-database snapshot then holds P5's core claim, that a
  // forecast pass writes NOT ONE row, at the same wire the Studio and MCP share. The pinned clock is
  // what makes the identical-answer half meaningful for `forecast_revenue`, whose period keys derive
  // from "today".
  forecast_weighted_pipeline: (fx) => {
    seedForecastWorld(fx, 'fwp');
    return { workspaceId: fx.workspaceId, groupBy: 'month' };
  },

  forecast_sales_kpis: (fx) => {
    seedForecastWorld(fx, 'fsk');
    return { workspaceId: fx.workspaceId, from: '2026-07-01', to: '2026-07-31' };
  },

  forecast_revenue: (fx) => {
    seedForecastWorld(fx, 'frv');
    return { workspaceId: fx.workspaceId, horizonMonths: 3 };
  },

  forecast_vs_actual: (fx) => {
    seedForecastWorld(fx, 'fva');
    return { workspaceId: fx.workspaceId, period: '2026-07' };
  },

  // --- G07, global search ------------------------------------------------------------------------
  // The one G07 verb is a READ, so this opt-in IS its conformance story (the C03/F00 argument): a
  // fan-out over nine entity tables plus the OP7 custom-field values is exactly the read most worth
  // proving inert on its happy path. The fixture seeds BOTH branches, a base-field hit (the contact
  // name) and a custom-field hit (an Aktenzeichen on that contact whose value also matches), so the
  // rule proves the composed search succeeds on real data, answers identically twice (ranking is
  // deterministic: exact > prefix > contains > custom-field-only, created_at DESC tie-break on a
  // pinned clock), and moves not one row.
  search_global: (fx) => {
    const c = fx.call('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'sg-c' });
    const defined = fx.call('define_field', {
      entityKind: 'contact',
      key: 'aktenzeichen',
      labelI18n: { 'de-CH': 'Aktenzeichen', en: 'File reference' },
      type: 'text',
      idempotencyKey: 'sg-def',
    });
    // The fixture's actor may be the agent, in which case the def lands as a P8 draft; confirming a
    // live field is a successful no-op, which keeps this scenario order-independent either way.
    fx.call('confirm_field', { fieldDefId: defined.fieldDef.fieldDefId, idempotencyKey: 'sg-conf' });
    fx.call('set_field_value', {
      entityKind: 'contact',
      entityId: c.contact.id,
      fieldKey: 'aktenzeichen',
      value: 'Muster-4471',
      idempotencyKey: 'sg-val',
    });
    return { workspaceId: fx.workspaceId, q: 'Muster' };
  },

  // --- H02, asset sub-ledger reads --------------------------------------------------------------
  // Both reads are driven on a REAL acquired asset (category -> draft asset -> primary acquisition),
  // so the whole-database snapshot proves they mutate nothing while returning a genuine transaction.
  asset_transaction_list: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-TXL',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-txl-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Drehbank',
      acquisitionDate: '2026-04-01',
      acquisitionCostRappen: 400000,
      idempotencyKey: 'as-txl-seed',
    });
    fx.call('asset_acquire', {
      assetId: asset.asset.id,
      date: '2026-04-01',
      acquisitionCostRappen: 400000,
      creditAccountId: fx.accId('1020'),
      idempotencyKey: 'as-txl-acq',
    });
    return { workspaceId: fx.workspaceId, assetId: asset.asset.id };
  },
  asset_transaction_get: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-TXG',
      name: 'Maschinen',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-txg-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id,
      name: 'Hobelmaschine',
      acquisitionDate: '2026-04-02',
      acquisitionCostRappen: 300000,
      idempotencyKey: 'as-txg-seed',
    });
    const acq = fx.call('asset_acquire', {
      assetId: asset.asset.id,
      date: '2026-04-02',
      acquisitionCostRappen: 300000,
      creditAccountId: fx.accId('1020'),
      idempotencyKey: 'as-txg-acq',
    });
    return { workspaceId: fx.workspaceId, id: acq.transaction.id };
  },

  // H06, the disposal preview: an ACTIVE asset + valid accounts, driven so `read means read` bites on
  // the verb that constructs the (unposted) disposal journal. It writes nothing, so the before/after
  // database snapshot must be identical.
  asset_disposal_preview: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-DPV', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'), glAccumDeprAccountId: fx.accId('1510'), glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-dpv-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id, name: 'Presse', acquisitionDate: '2026-04-03', acquisitionCostRappen: 500000, idempotencyKey: 'as-dpv-seed',
    });
    fx.call('asset_acquire', {
      assetId: asset.asset.id, date: '2026-04-03', acquisitionCostRappen: 500000, creditAccountId: fx.accId('1020'), idempotencyKey: 'as-dpv-acq',
    });
    return {
      workspaceId: fx.workspaceId, assetId: asset.asset.id, disposalDate: '2026-07-15',
      proceedsRappen: 420000, proceedsAccountId: fx.accId('1020'), gainLossAccountId: fx.accId('6900'),
    };
  },
  // H06, the disposal get: a genuinely disposed asset, read back by its disposal transaction id.
  asset_disposal_get: (fx) => {
    const cat = fx.call('asset_category_create', {
      code: 'MACH-DPG', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'), glAccumDeprAccountId: fx.accId('1510'), glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-dpg-cat',
    });
    const asset = fx.call('asset_create', {
      categoryId: cat.category.id, name: 'Stanze', acquisitionDate: '2026-04-04', acquisitionCostRappen: 600000, idempotencyKey: 'as-dpg-seed',
    });
    fx.call('asset_acquire', {
      assetId: asset.asset.id, date: '2026-04-04', acquisitionCostRappen: 600000, creditAccountId: fx.accId('1020'), idempotencyKey: 'as-dpg-acq',
    });
    const disp = fx.call('asset_dispose', {
      assetId: asset.asset.id, disposalDate: '2026-07-16', proceedsRappen: 500000,
      proceedsAccountId: fx.accId('1020'), gainLossAccountId: fx.accId('6900'), idempotencyKey: 'as-dpg-disp',
    });
    return { workspaceId: fx.workspaceId, transactionId: disp.transaction.id };
  },
  // H08, the maintenance-log reads: a real logged event, read by id and listed for its asset.
  asset_maintenance_log_get: (fx) => {
    const assetId = maintenanceAssetSeed(fx, 'mlog-g');
    const log = fx.call('asset_maintenance_log_create', {
      assetId, logDate: '2026-08-10', maintenanceType: 'calibration', title: 'Kalibrierung', idempotencyKey: 'mlog-g-seed',
    });
    return { workspaceId: fx.workspaceId, id: log.log.id };
  },
  asset_maintenance_log_list: (fx) => {
    const assetId = maintenanceAssetSeed(fx, 'mlog-l');
    fx.call('asset_maintenance_log_create', {
      assetId, logDate: '2026-08-11', maintenanceType: 'preventive', title: 'Wartung', costRappen: 8_000, idempotencyKey: 'mlog-l-seed',
    });
    return { workspaceId: fx.workspaceId, assetId };
  },

  // --- H09, the six fixed-asset REPORTS (pure reads over the H00-H08 cluster) ---------------------
  // Each seeds a real acquired (and for the disposal report, disposed) asset first, so the read runs
  // against genuine data and the whole-database snapshot is what proves it mutates nothing.
  asset_register_report: (fx) => {
    reportsAssetSeed(fx, 'rr');
    return { workspaceId: fx.workspaceId, filter: { status: ['active'] }, limit: 100 };
  },
  asset_depreciation_forecast: (fx) => {
    reportsAssetSeed(fx, 'df');
    return { workspaceId: fx.workspaceId, fromPeriod: '2026-05', toPeriod: '2026-10', groupBy: 'category' };
  },
  asset_disposal_summary: (fx) => {
    reportsAssetSeed(fx, 'ds', { dispose: true });
    return { workspaceId: fx.workspaceId, fromDate: '2026-01-01', toDate: '2026-12-31' };
  },
  asset_acquisition_summary: (fx) => {
    reportsAssetSeed(fx, 'ac');
    return { workspaceId: fx.workspaceId, fromDate: '2026-01-01', toDate: '2026-12-31' };
  },
  asset_nbv_summary: (fx) => {
    reportsAssetSeed(fx, 'nb');
    return { workspaceId: fx.workspaceId, groupBy: 'category' };
  },
  asset_end_of_life_list: (fx) => {
    reportsAssetSeed(fx, 'eol');
    return { workspaceId: fx.workspaceId, withinMonths: 60 };
  },
  // D241, area 11 Anlagen: the Swiss report set over a real acquired asset. The four optional reports are
  // switched on first (each off by default), so the read answers real figures rather than report_disabled.
  asset_schedule_report: (fx) => {
    reportsAssetSeed(fx, 'spg', { dispose: true });
    return { workspaceId: fx.workspaceId, year: '2026', includeAssets: true };
  },
  asset_tax_schedule_report: (fx) => {
    reportsAssetSeed(fx, 'tsr');
    fx.call('settings_set', { key: 'assets.tax_schedule_report', value: true, idempotencyKey: 'tsr-on' });
    return { workspaceId: fx.workspaceId, year: '2026' };
  },
  asset_tax_allowable_report: (fx) => {
    reportsAssetSeed(fx, 'tar');
    fx.call('settings_set', { key: 'assets.tax_allowable_report', value: true, idempotencyKey: 'tar-on' });
    return { workspaceId: fx.workspaceId, year: '2026' };
  },
  asset_anhang_report: (fx) => {
    reportsAssetSeed(fx, 'anh');
    fx.call('settings_set', { key: 'assets.anhang_report', value: true, idempotencyKey: 'anh-on' });
    return { workspaceId: fx.workspaceId, asOf: '2026-06-30' };
  },
  asset_insurance_list: (fx) => {
    reportsAssetSeed(fx, 'ins');
    fx.call('settings_set', { key: 'assets.insurance_list', value: true, idempotencyKey: 'ins-on' });
    return { workspaceId: fx.workspaceId };
  },
  asset_report_export: (fx) => {
    reportsAssetSeed(fx, 'exp');
    return { workspaceId: fx.workspaceId, report: 'schedule', format: 'csv', params: { year: '2026' } };
  },
  // The import's read twin runs the real create and opening inside a transaction it always rolls back:
  // the whole-database snapshot is what proves that a check of a valid file keeps nothing at all.
  asset_import_check: (fx) => {
    fx.call('asset_category_create', {
      code: 'IMPCHK',
      name: 'Übernommene Geräte',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 60,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'as-impchk-cat',
    });
    return {
      workspaceId: fx.workspaceId,
      csv: "Nummer;Bezeichnung;Kategorie;Anschaffungsdatum;Anschaffungswert;Kumulierte Abschreibung\r\nALT-9;Hobel;IMPCHK;01.03.2021;CHF 12'000.00;6'000.00\r\n",
      cutoverDate: '2026-01-01',
      offsetAccountId: fx.accId('2979'),
    };
  },

  // --- G15, the attention hub (pure reads composing the module work queues; own no table) ----------
  // The empty-workspace path is enough to prove non-mutation: both verbs read the providers (which
  // read other modules' reads) and the whole-database snapshot proves neither writes a row. With the
  // fixture's allow-all capabilities every registered queue is visible (agent_action, qr_match,
  // review_flag, dunning_run), so the summary answers a real { visibleQueues:4, total:0 } and the list
  // answers an empty page, and both mutate nothing. The F-01 decision fields an item carries
  // (decisionOptions, suggestedInvoiceId, reasonCode, consequence) are DERIVED per read and prove
  // themselves over real rows in test/attention/attention-decisions.test.mjs, incl. that acting through
  // an option twice writes once; the reads themselves stay pure.
  attention_summary: (fx) => ({ workspaceId: fx.workspaceId, topLimit: 5 }),
  attention_list: (fx) => ({ workspaceId: fx.workspaceId }),

  // --- A26 + A35, the agent queue and the oversight reads ---------------------------------------
  // Real data: `list_drafted_actions` runs over a really-seeded pending row; the three A35 reads run
  // over a real trace written by `agent_ask` (the stub runtime, the E05/E06 scenario door). Each is a
  // pure SELECT over the agent tables and the whole-database snapshot proves it writes nothing.
  list_drafted_actions: (fx) => {
    seedDraftedAction(fx, 'lda-read', 'set_aging_bucket_config', {
      workspaceId: fx.workspaceId,
      boundariesDays: [30, 60, 90],
      idempotencyKey: 'lda-inner',
    });
    return { workspaceId: fx.workspaceId };
  },
  list_agent_sessions: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    fx.call('agent_ask', { workspaceId: fx.workspaceId, text: 'Wie hoch ist der Umsatz?', idempotencyKey: 'las-seed' });
    return { workspaceId: fx.workspaceId };
  },
  get_agent_session: (fx) => {
    registerRuntime(stubAdapter(), stubManifest());
    const asked = fx.call('agent_ask', { workspaceId: fx.workspaceId, text: 'Wie hoch ist der Umsatz?', idempotencyKey: 'gas-seed' });
    return { workspaceId: fx.workspaceId, sessionId: asked.sessionId };
  },
  agent_trust_summary: (fx) => {
    seedDraftedAction(fx, 'ats-read', 'post_entry', { workspaceId: fx.workspaceId, idempotencyKey: 'ats-inner' });
    return { workspaceId: fx.workspaceId };
  },
  agent_booked: (fx) => {
    fx.call('post_entry', manualPost(fx.accId, 'ab-seed'));
    return { workspaceId: fx.workspaceId };
  },
  // M00: `delivery_status` is pre-workspace and takes no input. It reads the process runtime-state
  // singleton and the store's `PRAGMA user_version`, and writes nothing, so the whole-database
  // snapshot over a really-minted workspace is what proves the read is inert.
  delivery_status: () => ({}),
  // G04 item 20 (betrieb-5): the status answer over a book with one backup. It asks what other pages show and keeps nothing.
  system_status: (fx) => {
    fx.call('create_backup', { idempotencyKey: 'g04-st-seed' });
    return { workspaceId: fx.workspaceId };
  },
  // A23 US-A23.15 (firmen-u-1): one company alone leaves no line in its log, so the snapshot holds that the figures write nothing.
  // The line that several companies read together leave has its own tests (`test/api/companies-overview.test.mjs`).
  companies_overview: (fx) => ({ companies: [fx.workspaceId] }),
  // G04 / F-06: `list_restorable_backups` is pre-workspace too, a read over the backup DIRECTORY
  // (deps.backupDir, a temp dir in the fixture). It answers on an empty directory as well; the seed
  // takes one backup first so the read lists a real bundle with its generation.
  list_restorable_backups: (fx) => {
    fx.call('create_backup', { idempotencyKey: 'g04-lrb-seed' });
    return {};
  },
  // G20, implementation projects. `implementation_project_get` and `implementation_parallel_status`
  // read one project (created fresh on a future cutover); `implementation_project_list` reads the
  // workspace roster metadata. All three are pure SELECTs over the six governance tables and mint
  // nothing, so the whole-database snapshot over a really-created project proves each read inert.
  implementation_project_get: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ipg-read-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId };
  },
  implementation_project_list: (fx) => {
    fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ipl-read-proj' });
    return { workspaceId: fx.workspaceId };
  },
  implementation_parallel_status: (fx) => {
    const projectId = fx.call('implementation_project_create', { sourceSystem: 'bexio', cutoverDate: '2027-06-30', mwstMethod: 'effektiv', idempotencyKey: 'ips-read-proj' }).projectId;
    return { workspaceId: fx.workspaceId, projectId };
  },

  // G22, checklists. `checklist_templates` reads shipped data; `checklist_get` and `checklist_list`
  // derive a really-started 2026-Q2 run live (the checks, the computed-return hash) and write nothing:
  // the whole-database snapshot over the started run proves each read inert and answers identically twice.
  checklist_templates: (fx) => ({ workspaceId: fx.workspaceId }),
  checklist_get: (fx) => ({ workspaceId: fx.workspaceId, runId: seedChecklistRun(fx, 'chk-get-read') }),
  checklist_steps: (fx) => {
    seedOwnStep(fx, 'chk-steps-read');
    return { workspaceId: fx.workspaceId };
  },
  checklist_list: (fx) => {
    seedChecklistRun(fx, 'chk-list-read');
    return { workspaceId: fx.workspaceId };
  },
  // G22 §11: a fiscal year with its months and one of its months, derived live over the seeded books. Neither starts a
  // checklist: the whole-database snapshot is what holds that looking writes nothing.
  closing_overview: (fx) => {
    seedChecklistWorld(fx);
    return { workspaceId: fx.workspaceId, year: '2026' };
  },
  closing_get: (fx) => {
    seedChecklistWorld(fx);
    return { workspaceId: fx.workspaceId, period: '2026-06' };
  },

  // A38 (D129 leg 2), the MWST-Saldierung reads. `vat_settlement_preview` derives the settlement model
  // of a filed, tagged 2026-Q2 live (the movement read, A07's return, the lines) and writes nothing;
  // `vat_settlement_list` reads over a really-posted settlement; `vat_annual_reconciliation` derives the
  // two Art. 128 MWSTV reconciliations over the year with one quarter filed. The snapshot proves each
  // inert and identical twice.
  vat_settlement_preview: (fx) => {
    seedSettledQuarter(fx, 'vsp-read', false);
    return { workspaceId: fx.workspaceId, period: '2026-Q2' };
  },
  vat_settlement_list: (fx) => {
    seedSettledQuarter(fx, 'vsl-read', true);
    return { workspaceId: fx.workspaceId, year: '2026' };
  },
  vat_annual_reconciliation: (fx) => {
    seedSettledQuarter(fx, 'var-read', false);
    return { workspaceId: fx.workspaceId, year: '2026' };
  },

  // The Einrichten hub (02.12.2026): `setup_status` derives every step from the books and the setup settings on
  // each read and stores nothing. Over a book with a contact, a person's answers and a step set aside, the three
  // shapes (default, every step, one area) are proven inert and identical twice.
  setup_status: (fx) => {
    fx.call('create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH', idempotencyKey: 'sst-ct' });
    fx.call('settings_set', { key: 'setup.sells', value: 'services', idempotencyKey: 'sst-sells' });
    fx.call('settings_set', { key: 'setup.channels', value: 'invoice,till', idempotencyKey: 'sst-ch' });
    fx.call('settings_set', { key: 'setup.skipped_steps', value: 'F4', idempotencyKey: 'sst-skip' });
    return [
      { workspaceId: fx.workspaceId },
      { workspaceId: fx.workspaceId, show: 'all' },
      { workspaceId: fx.workspaceId, area: 'verkauf' },
    ];
  },
};

/**
 * A38's shared world: G22's effektiv/soll workspace with one tagged sale in 2026-Q2 and the quarter
 * filed through `vat_mark_filed`. With `settle` the quarter is also settled through the real verb, and
 * the settlement id is returned.
 */
function seedSettledQuarter(fx, prefix, settle) {
  seedChecklistWorld(fx);
  fx.call('post_entry', {
    date: '2026-05-15',
    source: 'manual',
    description: 'Beratung Mai',
    idempotencyKey: `${prefix}-sale`,
    lines: [
      { account: fx.accId('1100'), debit: 108100 },
      { account: fx.accId('3200'), credit: 100000, taxCode: 'UST81' },
      { account: fx.accId('2200'), credit: 8100 },
    ],
  });
  const filed = fx.call('vat_mark_filed', { period: '2026-Q2', idempotencyKey: `${prefix}-file` });
  if (filed.ok !== true) throw new Error(`seedSettledQuarter filing: ${JSON.stringify(filed)}`);
  if (!settle) return null;
  const settled = fx.call('vat_settlement_post', { period: '2026-Q2', idempotencyKey: `${prefix}-settle` });
  if (settled.ok !== true) throw new Error(`seedSettledQuarter settlement: ${JSON.stringify(settled)}`);
  return settled.settlementId;
}

/** G22's shared world: an effektiv/soll workspace with the default tax codes, so 2026-Q2 is filable. */
function seedChecklistWorld(fx) {
  fx.call('vat_seed_defaults', {});
  fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
}

/** A started `vat_period` run for 2026-Q2 on the shared world. Returns the run id. */
function seedOwnStep(fx, prefix) {
  const saved = fx.call('checklist_step_save', { templateId: 'month_close', title: 'Lagerliste ablegen', idempotencyKey: `${prefix}-step` });
  if (saved.ok !== true) throw new Error(`seedOwnStep: ${JSON.stringify(saved)}`);
  return saved.step;
}

function seedChecklistRun(fx, prefix) {
  seedChecklistWorld(fx);
  const started = fx.call('checklist_start', { templateId: 'vat_period', period: '2026-Q2', idempotencyKey: `${prefix}-start` });
  if (started.ok !== true) throw new Error(`seedChecklistRun: ${JSON.stringify(started)}`);
  return started.runId;
}

/**
 * H09's shared seed: a category, a draft asset, its primary acquisition (so the asset is active with a
 * real cost base and a sub-ledger acquisition row), and optionally a disposal. Returns the asset id.
 * Nothing here is H09's own surface: the reports read what H00-H06 wrote.
 */
function reportsAssetSeed(fx, prefix, opts = {}) {
  const cat = fx.call('asset_category_create', {
    code: `MACH-${prefix.toUpperCase()}`,
    name: 'Maschinen',
    depreciationMethod: 'straight_line',
    usefulLifeMonths: 12,
    glAssetAccountId: fx.accId('1500'),
    glAccumDeprAccountId: fx.accId('1510'),
    glDeprExpenseAccountId: fx.accId('6800'),
    idempotencyKey: `${prefix}-cat`,
  });
  const asset = fx.call('asset_create', {
    categoryId: cat.category.id,
    name: 'Fräse',
    acquisitionDate: '2026-04-01',
    acquisitionCostRappen: 1_200_000,
    idempotencyKey: `${prefix}-seed`,
  });
  fx.call('asset_acquire', {
    assetId: asset.asset.id,
    date: '2026-04-01',
    acquisitionCostRappen: 1_200_000,
    creditAccountId: fx.accId('1020'),
    idempotencyKey: `${prefix}-acq`,
  });
  if (opts.dispose === true) {
    fx.call('asset_dispose', {
      assetId: asset.asset.id,
      // D192 (critic r3 C1): never after the fixture clock (2026-07-16).
      disposalDate: '2026-07-16',
      proceedsRappen: 1_000_000,
      proceedsAccountId: fx.accId('1020'),
      gainLossAccountId: fx.accId('6900'),
      idempotencyKey: `${prefix}-disp`,
    });
  }
  return asset.asset.id;
}

/**
 * C03's shared world: one customer, an open deal with a close date, a won deal, a lost deal and a
 * sent deal-less quote, so all three revenue components, the KPI sample and the vs-actual pipeline
 * side are non-empty. Nothing here posts: C03 is a pure read model and its fixture honours that by
 * seeding only pipeline and quote state.
 */
function seedForecastWorld(fx, prefix) {
  const c = fx.call('create_contact', { partyRole: 'customer', name: 'Prognose AG', idempotencyKey: `${prefix}-c` });
  const open = fx.call('deals_create', {
    contactId: c.contact.id,
    title: 'Offen',
    valueMinor: 80000,
    expectedCloseOn: '2026-08-20',
    idempotencyKey: `${prefix}-open`,
  });
  const won = fx.call('deals_create', {
    contactId: c.contact.id,
    title: 'Gewonnen',
    valueMinor: 50000,
    idempotencyKey: `${prefix}-won`,
  });
  fx.call('deals_mark', { dealId: won.dealId, status: 'won', idempotencyKey: `${prefix}-w` });
  const lost = fx.call('deals_create', {
    contactId: c.contact.id,
    title: 'Verloren',
    valueMinor: 30000,
    idempotencyKey: `${prefix}-lost`,
  });
  fx.call('deals_mark', { dealId: lost.dealId, status: 'lost', lostReason: 'Preis', idempotencyKey: `${prefix}-l` });
  const quote = fx.call('quotes_create', {
    contactId: c.contact.id,
    lines: [{ description: 'Beratung', unitPriceMinor: 30000 }],
    validUntil: '2026-08-31',
    idempotencyKey: `${prefix}-q`,
  });
  fx.call('quotes_send', { quoteId: quote.document.id, idempotencyKey: `${prefix}-qs` });
  return { contactId: c.contact.id, openDealId: open.dealId, wonDealId: won.dealId };
}

/**
 * The recorded number of read verbs driven on real data. It goes UP.
 *
 * The opt-in above is the right shape and the wrong thing to leave unratcheted: with no floor, a
 * scenario deleted or commented out is a silence, and the verb quietly drops back to being covered
 * only by the rule that never reaches its happy path. That is the gap the real-data rule exists to
 * close, so the omission would be invisible in exactly the case that matters.
 *
 * WHAT IT DOES NOT CATCH, corrected after a critic measured all three mutations rather than two. A
 * RENAMED scenario is invisible to this floor, because the COUNT is unchanged: the net effect is
 * caught, but by a different rule, the pre-existing cross-check that every name in `READ_SCENARIOS`
 * is a read verb in the registry (`preview_bank_opening_balance_RENAMED: has a read scenario but is
 * not a read verb in the registry`). The docstring used to claim the rename as well, which is the
 * same defect as a tool description claiming a refusal it does not make: a guard whose stated reach
 * exceeds its actual reach invites the next author to stop looking.
 *
 * `DECLARED_FLOOR` in `test/style/result-payload-is-declared.test.mjs` is the same instrument for
 * the same problem, and it is asserted BOTH as a floor and as an equality: the floor is what stops
 * coverage falling, and the equality is what makes adding a scenario and raising the number one
 * commit rather than two. `conformance.test.mjs` asserts both against this constant.
 *
 * Two was a starting position, not a boast: A19's preview and A07's eCH-0217 export, one from each
 * side of the merge. F11 makes it three by adding A05's `vat_saldo_generations`, and D00's
 * remediation makes it four by adding `price_resolve`. E00 makes it five with `files_get_content`,
 * whose happy path is a statutory duty rather than a convenience. A25 makes it seven with
 * `export_journal` and `export_vat`, the two file-producing reads a Treuhänder files with. G11
 * makes it nine with `migration_get_check` (the record an approval binds to) and
 * `migration_export_check` (the Prüfbericht file). B03 makes it thirteen with its whole verb
 * surface, because a capability that is ONLY reads has no write scenario to carry its happy path.
 * F00 makes it fifteen the same way: the dashboard's two reads ARE the capability, and a verb that
 * fans out into seven source engines is the read most worth proving inert on its happy path.
 * C03 makes it nineteen with its whole verb surface, the B03 argument again: a read-only
 * capability has no write scenario to carry its happy path, and P5's "a forecast pass writes NOT
 * ONE row" is exactly the claim the whole-database snapshot holds.
 * D96 makes it THIRTY-THREE with `egress_self_test`, and this one is the exception that proves the
 * shape: it is the ONE read verb that DOES write on its happy path, a local draft (draft_run +
 * mail_draft) it persists to prove the local-first claim. Its scenario is driven under the
 * `READ_WRITE_CARVEOUTS` carve-out below, which bounds the tolerated write to exactly those two
 * tables; the whole-database snapshot the rule takes then still bites on any OTHER table it might
 * touch. Before D96 it had no scenario, so the "no read writes on real data" rule passed it by never
 * reaching its happy path, which is the exact silence this floor exists to forbid.
 * G07 makes it THIRTY-SEVEN with `search_global`, the C03 argument again: a read-only capability
 * has no write scenario to carry its happy path, and a verb that fans out over nine entity tables
 * plus the custom-field values is the read most worth proving inert on real data.
 * Raise it with each read verb whose happy path becomes worth driving, and when every read verb
 * has a row, make the rule mandatory and delete this.
 * G06 makes it THIRTY-EIGHT: `notifications_list` (the self-scoped queue plus its live
 * unreadCount over a really-delivered row) and `notifications_list_preferences` (the synthesised
 * wildcard defaults alongside a stored override), both pure reads under the whole-database snapshot.
 * J02 makes it FORTY-SEVEN (+4): `inventory_balance` (on-hand as the pure SUM over a real receipt),
 * `inventory_movement_list` (the history with its server-computed running balance),
 * `inventory_movement_get` (one real movement) and `inventory_get_config` (the negative-stock
 * posture), each driven over a seeded movement so the read runs on real ledger data, not the empty
 * path.
 * J03 makes it FIFTY-ONE (+4): `inventory_valuation_preview`, `inventory_valuation_methods`,
 * `inventory_valuation_layers` and `inventory_valuation_method_history`. These four are the strongest
 * case in the list for a read scenario, because "valuing inventory writes nothing" is the CLAIM the
 * capability rests on: J03 produces the balance-sheet figure and J06 books it, and if a preview left
 * a row behind then the pure-read design would be a story rather than a fact. The whole-database
 * snapshot over a really-seeded receipt is what turns it into one.
 * I06 makes it SEVENTY (+10): the whole procurement-analytics verb surface
 * (`procurement_open_commitments` / `_match_status` / `_spend_summary` / `_supplier_scorecard` /
 * `_requisition_pipeline` / `_grir_clearing` / `_landed_cost_variance` / `_po_cycle` / `_anomalies`
 * / `_po_history`). The C03 / I05 argument again: a read-only capability has no write scenario to
 * carry its happy path, and "a procurement analytics pass writes NOT ONE row" is the exact claim the
 * whole-database snapshot holds. Nine run on the empty workspace; `_po_history` on a seeded PO.
 * J04 makes it SEVENTY-NINE (+3): `inventory_stocktake_report` (the variance report over a counted
 * line), `inventory_stocktake_get` (one session with its frozen lines) and `inventory_stocktake_list`
 * (the session list with live progress). A stocktake report reads the J02 snapshot and the session's
 * own lines and mints nothing (P5); the whole-database snapshot over a really-seeded session proves it.
 * J05 makes it EIGHTY-THREE (+4): `inventory_reason_list` and `inventory_reason_get` (the reason
 * catalog), `inventory_adjust_list` (the manual-adjustment history joined to reason + item + location)
 * and `inventory_adjust_analysis` (the shrinkage / write-down aggregation). Each reads the reason master
 * and the inventory_adjustment linkage over the J02 ledger and mints nothing; the whole-database
 * snapshot over a really-seeded reason + posted adjustment is what proves it.
 * J07 makes it NINETY-THREE (+10): the whole inventory agent-tools verb surface
 * (`inventory_stock_position` / `_low_stock` / `_valuation_status` / `_movement_history` /
 * `_anomalies` / `_cycle_count_status` / `_lot_trace` / `_slow_movers` / `_alerts` /
 * `_reorder_candidates`). The C03 / I05 / I06 argument once more: a read-only capability has no write
 * scenario to carry its happy path, and "J07 owns no table and posts NOT ONE row" is the exact claim
 * the whole-database snapshot holds. Each is driven over a seeded receipt movement so the read runs on
 * real ledger data, not the empty path.
 * A26 + A35 make it NINETY-NINE (+4): `list_drafted_actions` (the queue's read face, over a seeded
 * pending row), and the three oversight reads (`list_agent_sessions` / `get_agent_session` over a
 * real trace written by `agent_ask`, `agent_trust_summary` over the queue). Pure SELECTs over the
 * agent tables; the snapshot proves each writes nothing.
 * M00 makes it ONE HUNDRED (+1): `delivery_status`, the pre-workspace process read (mode, version,
 * schema generation, bound host/port, scheduler tick). It reads the runtime-state singleton and
 * `PRAGMA user_version` and writes no row; the whole-database snapshot proves it inert.
 * M02 makes it ONE HUNDRED AND THREE (+3): `get_sync_contract` and `sync_stream_status` over a fresh
 * workspace (publishing off), and `sync_stream_read` over an enabled workspace with one posted entry.
 * All three are pure SELECTs over the sync outbox/state; the snapshot proves each writes nothing.
 * `sync_artifact_read` is deliberately absent (this build produces no artifact.* handles, so it can
 * only answer artifact_not_found, and a read scenario must succeed), covered by the read-only rule.
 * G20 makes it ONE HUNDRED AND SEVEN (+3): `implementation_project_get` and
 * `implementation_parallel_status` over a really-created project, and `implementation_project_list`
 * over the workspace roster. All three are pure SELECTs over the six governance tables; the
 * whole-database snapshot over a created project proves each read inert.
 * F-06 (J7.2) makes it ONE HUNDRED AND EIGHT (+1): `list_restorable_backups`, the pre-workspace
 * read over the backup DIRECTORY (deps.backupDir), driven after one `create_backup` so it lists a
 * real bundle with its generation. It opens no database and the snapshot proves it writes nothing.
 * F-03 (the booking paths, A20) makes it ONE HUNDRED AND NINE (+1): `list_bank_statements` over a
 * workspace with one imported camt.053, a pure SELECT over `bank_statement` and `bank_txn`; the
 * snapshot proves it inert.
 * G22 makes it ONE HUNDRED AND TWELVE (+3): `checklist_templates` (shipped data), `checklist_get` and
 * `checklist_list` over a really-started 2026-Q2 run, each deriving the live checks and the
 * computed-return hash and writing nothing; the snapshot proves each inert and identical twice.
 * A38 (D129 leg 2) makes it ONE HUNDRED AND FIFTEEN (+3): `vat_settlement_preview`, `vat_settlement_list`
 * and `vat_annual_reconciliation` over a filed, tagged 2026-Q2 (one of them over a really-posted
 * settlement), each a derivation from the ledger and A07's return, writing nothing.
 * A39 (the lean bank inbox) makes it ONE HUNDRED AND TWENTY-ONE (+1): `list_bank_inbox` over a booked
 * and an open line, a pure SELECT; the whole-database snapshot proves it writes nothing.
 * A40 (payment timing) makes it ONE HUNDRED AND TWENTY-FOUR (+3): `liquidity_forecast` (weekly, with a
 * plan overlaid), `liquidity_plan_get` and `liquidity_plan_list` over a really-proposed plan; the
 * forecast recomputes and stores nothing, and the snapshot proves all three inert.
 * D152's amendment makes it ONE HUNDRED AND TWENTY-FIVE (+1): `compose_entry`, both modes (`expand` of
 * an intent onto a draft, `decompose` of a draft and of a posted entry) in a book holding both, driven
 * between one snapshot and the next (critic R4-E3).
 * D178 point 7 makes it ONE HUNDRED AND TWENTY-NINE (+2): `prefs_list` (one area) and `prefs_get`, each
 * over a value the calling seat really stored; pure SELECTs, and the snapshot proves both inert.
 * D178 (A20 §11.3) adds two more (+2, ONE HUNDRED AND THIRTY-TWO): `bank_csv_preview` over a file with a preamble and a total row through
 * a saved mapping, and `get_bank_csv_mapping` over a saved one; both pure SELECTs, the snapshot proves
 * them inert.
 * D178 point 13 adds `dashboard_series` (+1, ONE HUNDRED AND THIRTY-THREE): a pure SELECT over the ledger and the Erfolgsrechnung, proven inert.
 * N00 adds two (+2, ONE HUNDRED AND THIRTY-FIVE): `workspace_brief` over a seeded chart, VAT codes and a
 * really-stored note, and `hausbuch_notes` over a stored counterparty note; both pure reads, proven inert.
 * N02 (D183) adds `belegeingang_status` (+1, ONE HUNDRED AND THIRTY-SIX): pure SELECTs over the scan row,
 * the settings and the waiting captures, proven inert over a book with a capture waiting.
 * D190 adds `export_statements` over a date range (+1): two calls into A08's renderer, proven inert.
 * D198 adds two (+2, ONE HUNDRED AND FORTY): `get_settlement_source` over a pulled source and
 * `settlement_payout_for_bank_line` over a pulled payout and its bank line; both pure SELECTs, proven inert.
 * A42 adds `settlement_review` (+1, ONE HUNDRED AND FORTY-ONE): the feed fetched and the real import run inside
 * a discarded transaction; the snapshot proves the dry run leaves nothing.
 * A43 adds `validate_settlement` (+1, ONE HUNDRED AND FORTY-TWO): the reader over a document, proven inert.
 * A43 §2 adds two more (+2, ONE HUNDRED AND FORTY-FOUR): `settlement_from_table` over a saved template and mapping,
 * and `get_settlement_table_mapping` over a saved mapping; both pure reads, proven inert.
 * D202 adds `settings_history` (+1, ONE HUNDRED AND FORTY-FIVE): the history of a really-changed setting, proven inert.
 * D203 adds two (+2, ONE HUNDRED AND FORTY-SEVEN): `turnover_summary` and `settlement_periods` over a pulled feed;
 * both pure SELECTs over the ledger and the settlement record, proven inert.
 * D211 adds `area_figures` (+1, ONE HUNDRED AND FORTY-NINE): three areas over the costing world, the tiles,
 * queues and COUNT helpers it fans into proven inert by the snapshot.
 * D239 (B03) adds four (+4, ONE HUNDRED AND FIFTY-SEVEN): `costing_time_report` (by person with capacity, and by
 * customer), `costing_budget_alerts` over a project past its alert share, `costing_budget_cap_check` and
 * `costing_capacity_list`, each over the costing world; pure SELECTs, proven inert.
 * D241 adds seven (+7, ONE HUNDRED AND SIXTY-FOUR with D239's four): the Anlagespiegel, the four optional Swiss asset reports with
 * their settings switched on, the export and the import check, each over a real acquired asset, proven inert
 * (the import check runs the real create and opening inside a transaction it always rolls back).
 * D242 adds two (+2, ONE HUNDRED AND SIXTY-SIX): area 12's payroll reads, proven inert.
 * The Einrichten hub adds `setup_status` (+1, ONE HUNDRED AND SIXTY-SEVEN): three shapes over a book with a
 * contact, answers and a step set aside, proven inert.
 * A04's opening-balance step adds two: `preview_opening_balances` (a set that ties out and one with a difference
 * booked to 9100) and `read_opening_import_file` (text and base64), proven inert.
 * A10 adds `list_number_ranges`. Together with the hub's one, the integration of 02.12.2026 drives ONE HUNDRED
 * AND SEVENTY.
 * A44 step 1 adds three (+3, ONE HUNDRED AND SEVENTY-THREE): `approval_rules_list`, `approval_route_preview` (a real
 * submitted order by id, typed values below the band, a foreign bill amount with its rate) and `approval_rules_check`,
 * each over a book with a set threshold, proven inert.
 * The invoice build adds `document_sheet` (+1): a draft and an issued invoice laid out, proven inert.
 * turnover-2 adds `turnover_entries` (+1): the bookings behind one source's turnover over a pulled feed, proven inert.
 * turnover-2 adds three more (`turnover_board_get`, `turnover_chart_data`, `turnover_ask`) over a pulled feed and a changed board (+3).
 * D303 Insights adds six (`insights_board_get`, `insights_chart_data`, `insights_drill`, `insights_suggestions`,
 * `insights_ask`, `insights_refresh_status`) over a book with a Bankkonto, two bookings and a changed board.
 * G22 §11 (the page «Abschluss») adds two: `closing_overview` and `closing_get`, each over
 * the seeded June 2026, starting no checklist.
 *
 * A42 §17 (the Umsatz page) adds its reads: the board, a chart's figures and the bookings behind one.
 *
 * D04.1 adds `price_explain`, over a stored order line; D04.6 `price_rules_list` and `price_sheet`; D04.4a `price_rules_get`.
 *
 * D00 US-D00.25 adds `item_history` (+1): the changes of a really-changed item, proven inert.
 *
 * A10 D315 adds `document_sheet`, the printed sheet of a stored document.
 *
 * D00 US-D00.71 adds `item_number_ranges`, over a book that has given one number.
 *
 * C00 US-C00.40 adds `contact_templates`, over a book that takes one by itself.
 * D346 (US-A11.35) adds `issue_preview`, which runs the real issue and rolls it back: nothing of it may stay.
 *
 * The Übersicht row «Vom Agenten gebucht» (pick u3) adds `agent_booked`, over a posted entry.
 *
 * A07 US-A07.14 adds `vat_bookings_export`, the bookings behind the VAT return.
 *
 * A05 US-A05.7 adds `vat_rate_change`, what a new rate touches in open work.
 *
 * G04 item 20 and A23 US-A23.15 add `system_status` and `companies_overview`.
 */
export const READ_SCENARIO_FLOOR = 221;

/**
 * THE ONE BLESSED READ-VERB WRITER (D96), and nothing else.
 *
 * The conformance "no read verb writes on real data" rule holds every read verb to a whole-database
 * snapshot: run it on a set-up workspace, and not one row may differ. `egress_self_test` is the sole
 * deliberate exception. It STAYS a read verb (D96 kept it gated on `egress.read`, held by every role
 * including a viewer, because the offline proof is a trust feature everyone must be able to run), but
 * to PROVE the local-first claim it runs the real E04 -> E06 draft loop under the hard egress probe,
 * which persists a LOCAL draft. That draft is benign (no money, no send, no network, in the user's
 * own workspace), so D96 blesses the write rather than re-classifying the verb.
 *
 * The blessing is BOUNDED, not blanket. The value is the exact set of tables the verb may touch: a
 * local draft is `draft_run` (E06's run row) plus `mail_draft` (E04's Drafts write) and NOTHING
 * else. The rule enforces the bound with the same whole-database snapshot: every table that changed
 * must be in this set, so `egress_self_test` writing a money, ledger or audit row FAILS exactly as
 * any other write would, and because no other verb is a key here, the rule is not loosened for
 * anything else. A read verb that is NOT in this map still faces the unmodified "not one row may
 * differ" assertion.
 */
export const READ_WRITE_CARVEOUTS = Object.freeze({
  egress_self_test: Object.freeze(['draft_run', 'mail_draft']),
});

/**
 * THE ONLY ESCAPE HATCH IN THE GATE.
 *
 * §H-IDEMPOTENT says every write takes an idempotency key. A verb listed here does not, and the
 * reason has to survive being read cold by someone else. Adding a name here is a deliberate edit in
 * a reviewed diff, which is the point: a new verb that quietly forgot its key goes RED instead of
 * disappearing into a skip.
 *
 * Being on this list buys ONE rule and nothing else. Every verb here is still double-called by the
 * gate and still has to settle: that is what makes the "naturally idempotent" claim below a tested
 * claim rather than a comment.
 *
 * The shared reason across the list: these are ABSOLUTE state-setting writes (set this field, put
 * this row in this state), not relative ones. A duplicate delivery re-asserts the same state and
 * cannot double-count, so a key would buy replay protection nothing needs. §H-IDEMPOTENT bites on
 * writes that MINT or MOVE something, and those all carry a key.
 */
export const IDEMPOTENCY_KEY_EXEMPT = Object.freeze({
  repair_install_start:
    'Asserts the absolute state "the repair of the warning about this version installs now" for this install: the installer holds one run per version, so a second delivery finds it running and starts nothing, and no book row is written (O01 section 2d).',
  repair_install_cancel:
    'Asserts the absolute state "no install of this repair is planned or running" for this install: a second delivery finds nothing to stop, and no book row is written (O01 section 2d).',
  whats_new_mark_seen:
    'Asserts the absolute state "the notes up to the running version are read" for this install (one small file in the support folder, rewritten whole): a second delivery writes the same marker, so a key would add ceremony without adding a guarantee (O00 section 5).',
  autopilot_mark_seen:
    'Asserts the absolute state "this digest day (or this schedule note) is closed" for the workspace, one row per thing (INSERT OR IGNORE on its primary key): a second delivery finds it closed, answers alreadySeen and writes nothing, so a key would add ceremony without adding a guarantee (N04 section 6).',
  inventory_ensure_default_location:
    'Idempotent by construction (J00): it takes no input beyond the workspace and asserts the absolute state "a MAIN/DEFAULT warehouse+location pair exists". A second call re-reads the same pair rather than minting a second one, guarded by the one-default-per-workspace and one-default-per-warehouse partial-unique indexes, so a key would add ceremony without adding a guarantee.',
  set_diagnostics:
    'Sets the error-recording preference to an absolute value on this computer. A second delivery re-asserts the same boolean and cannot accumulate, so a key would add ceremony without adding a guarantee (G08 section 5).',
  clear_diagnostics:
    'Asserts the absolute state "the journal is empty". Clearing an already-empty journal is the same empty journal, so there is nothing a replay could double (G08 section 5).',
  set_fiscal_config: 'Sets fields to absolute values. Re-applying the same config is the same config.',
  dispatch_text_upsert:
    'Asserts the absolute state of one (documentKind, locale) text slot: a second delivery re-asserts the same subject/body and cannot accumulate, and a value-identical upsert is a FULL no-op that touches nothing, updated_at included (G05 section 10.4).',
  dispatch_text_reset:
    'Asserts the absolute state "this (documentKind, locale) slot has no saved text": a second delivery finds the slot already unsaved, answers ok with unchanged:true and touches nothing (G05 section 10.4).',
  advance_onboarding_step:
    'Sets the wizard resume pointer (path, step) to absolute values, one row per workspace. A replay re-asserts the same pointer; nothing accumulates and nothing downstream gates on it (G03 section 4).',
  advance_move_step:
    'Sets the move-checklist resume pointer (direction, per-step done state) to absolute values, one row per workspace, the advance_onboarding_step shape verbatim: a replayed done keeps the original timestamp, a replayed abandon of an absent row is the same absent row, and nothing downstream gates on it (M03 section 3.1).',
  set_vat_method: 'Sets the method/timing pair absolutely. A replay re-asserts the same pair.',
  set_fx_method:
    'Sets one Steuerperiode conversion basis to an absolute value, and re-asserting the same basis writes nothing at all (that no-op is what keeps a retry safe after the period has locked).',
  set_creditor_profile: 'Overwrites the one creditor row with the values given. No accumulation.',
  prefs_set:
    'Sets one of a person\'s own preferences (the caller\'s, or the person an agent names with forPerson, D213) to an absolute value (D178 point 7, G00 spec §10.3). A replay re-asserts the same value and writes nothing, because a set to the value in force is a no-op; a per-workspace key memo would also let one actor replay another actor\'s key and read its answer.',
  prefs_reset:
    'Asserts the absolute state "this key (or area) holds no stored value of the calling seat" (D178 point 7). A replay finds nothing stored and removes nothing, so there is nothing a key could double.',
  insights_chart_add:
    'Puts one chart on the person\'s board preference (D303). Its id is the caller\'s or the hash of its spec, so a replay finds the same chart already there and writes nothing; a different chart under a taken id is chart_exists.',
  insights_chart_update:
    'Sets absolute field values on one chart of the person\'s board preference (D303). A replay sets the same values and the unchanged board is not written (a set to the value in force is a no-op).',
  insights_chart_remove:
    'Asserts the absolute state "this chart is not on the board" (D303). A replay finds it gone and removes nothing.',
  insights_board_arrange:
    'Sets the board\'s order and sizes to absolute values (D303). A replay re-asserts the same arrangement and writes nothing.',
  insights_board_reset:
    'Asserts the absolute state "the board preference holds no stored value", the starter board (D303). A replay finds nothing stored.',
  insights_marks_clear:
    'Asserts the absolute state "no chart carries a new or changed mark" (D303). A replay finds nothing to clear and writes nothing.',
  insights_refresh_mark:
    'Sets the agent\'s last look to now and the newest posted booking (D303). The same instant and the same booking replay to the same value, a no-op; a later look is a new fact, never a double.',
  turnover_chart_add:
    'Puts one chart on the person\'s Umsatz board preference (turnover-2). A replay finds the same id, or without one the very same chart, already there and writes nothing; a different chart under a taken id is chart_exists.',
  turnover_chart_update:
    'Sets absolute field values on one chart of the person\'s Umsatz board preference. A replay sets the same values and the unchanged board is not written.',
  turnover_chart_remove:
    'Asserts the absolute state "this chart is not on the Umsatz board". A replay finds it gone and removes nothing.',
  turnover_board_arrange:
    'Sets the Umsatz board\'s order and sizes to absolute values. A replay re-asserts the same arrangement and writes nothing.',
  turnover_board_reset:
    'Asserts the absolute state "the Umsatz board preference holds no stored value", the drafted board. A replay finds nothing stored.',
  turnover_board_restore:
    'Sets the whole Umsatz board to the charts given, an absolute value. A replay re-asserts it and writes nothing.',
  turnover_start_set:
    'Sets which Umsatz board everyone starts with to an absolute one: the caller\'s as it stands, the drafted one, or an earlier one. A replay finds the same board in force and writes no row.',
  turnover_marks_clear:
    'Asserts the absolute state "no chart of the Umsatz board carries a mark". A replay finds nothing to clear and writes nothing.',
  set_ebill_config: 'Upserts the one eBill config row per workspace to an absolute biller_pid. A replay re-asserts the same value; nothing accumulates (A32 section 4).',
  update_company_profile: 'A patch of absolute field values onto the single profile row.',
  update_account: 'A patch of absolute field values onto one account. Replay is a no-op.',
  account_axis_rule_set:
    'Sets one account\'s cost-centre rule to an absolute value (D285 KR2): the rule, its fixed cost centre and the derived switch in one UPDATE of the account row. A replay writes the same values again, so nothing accumulates.',
  archive_account: 'Puts one account in the archived state. Already archived stays archived.',
  unarchive_account: 'Puts one account in the active state. Already active stays active.',
  archive_cost_center: 'Puts one cost centre in the archived state. Idempotent by construction.',
  unarchive_cost_center: 'Puts one cost centre in the active state. Idempotent by construction.',
  delete_cost_center:
    'Removes one row addressed by id. A second delete finds nothing and rejects; it cannot delete twice.',
  vat_seed_defaults: 'Seeds the default codes as upserts keyed by code. Re-seeding converges.',
  vat_code_deactivate: 'Puts one tax code in the inactive state. Already inactive stays inactive.',
  vat_code_reactivate: 'Puts one tax code in the active state. Already active stays active.',
  account_set_tax_default: 'Sets one account default tax code absolutely.',
  update_contact: 'A patch of absolute field values onto one contact.',
  archive_contact: 'Puts one contact in the archived state.',
  unarchive_contact: 'Puts one contact in the active state.',
  update_item: 'A patch of absolute field values onto one item.',
  archive_item: 'Puts one item in the archived state.',
  unarchive_item: 'Puts one item in the active state.',
  set_role:
    "Sets one member's role to an absolute value. A replay re-asserts the same role and returns early without writing, so there is nothing an accumulation could accumulate (A24 section 4).",
  revoke_api_token:
    'Asserts the absolute state "this token is revoked" (a timestamp set once). A second revoke finds it revoked and answers the same without writing (D264).',
  revoke_member:
    'Asserts the absolute state "this member has no access". A second revoke finds no row and settles to the same answer rather than rejecting, because a replay of a completed revoke must answer what the first call made true (A24 section 4).',
  set_member_suspended:
    'Sets one membership to an absolute paused or active state. A replay finds the state already set and answers changed: false without writing (D278 V1).',
  set_member_expiry:
    'Sets one membership\'s last day to an absolute value (or none). A replay finds the same day stored and answers changed: false without writing (D278 V1).',
  set_role_action_rights:
    'Replaces one role\'s list of blocked actions with an absolute list. A replay finds the same list and answers changed: false without writing (D281 V5).',
  set_role_area:
    'Sets one area of a role to an absolute word or tick, or gives and takes named rights. A replay finds the same rights and answers changed: false without writing (US-A24.29).',
  set_members:
    'Sets each named membership to absolute values, all or nothing. A replay finds them set and answers changed: 0 without writing (US-A24.88).',
  enable_automation_rule:
    'Puts one rule in the enabled state. Already enabled stays enabled, and there is no second enabling a key could prevent (G01 section 5).',
  disable_automation_rule:
    'Puts one rule in the disabled state. Deliberately the cheapest call in the capability to make, because it is the stop button: a required key is one more thing between a person and halting a rule that is writing to the ledger (G01 section 4).',
  archive_automation_rule:
    'Asserts the absolute state "this rule is retired and disabled". A second archive finds it already retired and settles to the same answer (G01 section 5).',
  run_due_automations:
    'SELF-KEYED, and this is the one exemption here that is a property of the mechanism rather than of the verb. Every occurrence the tick produces derives its own event_ref from asOf, and the UNIQUE index on automation_run refuses a second run row for it, so a replayed tick cannot fire anything twice no matter what key the caller passed. An idempotencyKey would key the TICK, which is not the thing that must not repeat (G01 section 4).',
  accept_invite:
    'Binds one session actor to one invited identity, addressed by a token that is itself the key. A replay finds the invite already accepted and returns the same membership; there is no second membership a key could prevent, and the verb is pre-workspace so there is no tenant to scope a key to (A24 section 4).',
  portal_resolve:
    'Token-authenticated read-through that STAMPS last_resolved_at to an absolute now() and appends the revDSG access-trail audit row every time the token is seen (F02 section 3). It mints and moves nothing: a replay re-stamps the same instant so the grant row does not move, and the audit row it appends is the access trail, which is meant to grow per resolve. A key would guard a replay that cannot double-count, and the verb is pre-workspace so there is no tenant to scope one to.',
  pause_recurring_schedule:
    'Puts one schedule in the paused state. Already paused settles to the same answer (A12 section 5).',
  resume_recurring_schedule:
    'Puts one schedule in the active state. Already active settles to the same answer (A12 section 5).',
  end_recurring_schedule:
    'Puts one schedule in the terminal ended state. Ending an ended schedule settles to the same answer rather than rejecting, because a replay of a completed end must answer what the first call made true (A12 section 5).',
  mine_rules:
    'SELF-KEYED, the run_due_automations exemption in mechanism: every Vorschlag the miner drafts is keyed mine:<counterparty key>:<shape hash>, and enqueueDraftedAction answers a second draft under a known key from the row it already minted (pending, executed or rejected), so a replayed run drafts nothing twice whatever key the caller passed. An idempotencyKey would key the RUN, which is not the thing that must not repeat (N03 section 4).',
  run_due_recurring:
    'SELF-KEYED, the run_due_automations exemption in mechanism: every occurrence derives its key from (schedule_id, period_key) for the create_document / issue_invoice it invokes, and the partial UNIQUE index on recurring_run_log refuses a second settle of the same period. An idempotencyKey would key the TICK, which is not the thing that must not repeat (A12 section 4).',
  // N01: the batch writes and the dispatcher, each keyed by what it runs.
  post_entries:
    'SELF-KEYED per item (N01 US-N01.6): every item is one post_entry carrying its OWN idempotencyKey (an item without one is refused), so a second call replays each item\'s own act and posts nothing. A batch key would key the batch, which is not the thing that must not repeat.',
  approve_drafted_actions:
    'Addressed by actionIds, each of which IS a key (N01 US-N01.7): a second call finds every id resolved and answers already_resolved without running anything, and an id that does run is one approve_drafted_action whose replayed verb carries its own stored key.',
  reject_drafted_actions:
    'Addressed by actionIds, each of which IS a key (D196 item 9): every id is one reject_drafted_action, which asserts the absolute state "this drafted action is rejected"; a second call finds every id rejected and each answers already_rejected with the reason the row already holds, writing nothing to the row.',
  undo_bookings:
    'Addressed by entryIds or actionIds, each of which IS a key (picks u3 and u4): a booking can be reversed once, so a second call finds the reversal on record and answers alreadyUndone, writing nothing; each reversal additionally runs under a key derived from the booking.',
  call_tool:
    'A dispatcher (N01 US-N01.9): the named verb carries its own idempotencyKey in args, or is itself exempt for its own written reason, so a second call replays the named verb exactly as calling it directly would. A key on call_tool would key the dispatch, which moves nothing.',
  approve_drafted_action:
    'Addressed by actionId, which IS the key: a second approve finds the action already executed and replays the STORED result, so there is no second execution a key on this verb could prevent. The replayed verb additionally carries its own stored idempotency key, so even a re-approve after a crash cannot double-post (A26 section 4).',
  reject_drafted_action:
    'Asserts the absolute state "this drafted action is rejected", addressed by actionId. A second reject of a rejected row settles to the same answer and an executed row refuses, so there is nothing an accumulation could accumulate (A26 section 4).',
  stock_stocktake_count:
    "Sets one stocktake line's counted_qty to an absolute value, addressed by (session, item, location). A replay re-asserts the same count and writes the same value, so there is nothing an accumulation could accumulate; the count is not a ledger object and mints nothing until commit (D01 section 2, US-D01.6).",
  procurement_run_due:
    'SELF-KEYED, the retainer_run_due exemption in mechanism (D236 Einkauf). A reorder draft is claimed once per supplier and day in reorder_auto_run, and a backorder requisition once per sales-order line by the requisition_source_once unique index, so a second tick finds every draft and requisition already made and writes nothing, whatever key the caller passed. An idempotencyKey would key the TICK, which is not the thing that must not repeat.',
  retainer_run_due:
    'SELF-KEYED, the run_due_recurring exemption in mechanism (B04 section 4). Every period it bills derives its idempotency from the (retainer_id, period_key, fee) uniqueness guard, so a second tick over the same days finds each period already invoiced and generates nothing, whatever key the caller passed. An idempotencyKey would key the TICK, which is not the thing that must not repeat.',
});

/**
 * Tables the "a replay changes nothing" comparison ignores for a key-EXEMPT verb.
 *
 * A key-carrying verb replays its stored result and touches nothing at all, so it is compared
 * against the WHOLE database. A key-exempt verb genuinely re-runs, and re-running an audited write
 * stamps a second audit row. That is correct behaviour and not a defect: the audit trail is supposed
 * to record that a second request arrived. What must not change is the BUSINESS state, so those two
 * tables (and only those two) are excluded for exempt verbs.
 */
export const AUDIT_TABLES = Object.freeze(['audit_log', 'audit_head']);
