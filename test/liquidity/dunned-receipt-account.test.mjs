// @ts-nocheck
// D254 item 3 (owner, 27.11.2026): A DUNNED INVOICE'S RECEIPT LANDS ON THE ACCOUNT ITS LATEST SENT REMINDER NAMED.
//
// After the SIX IG v2.4 cutover (14.11.2026) a reminder may ask to be paid into another account than its invoice
// froze (D251 decision 3: a EUR invoice issued on the CHF QR-IBAN before the cutover is reminded on the book's EUR
// account, frozen per item in `dunning_item.reminder_account`). A forecast solved on chosen accounts read only the
// invoice's own frozen account, so the customer's payment was counted on (or excluded from) the account the customer
// was no longer asked to pay into.
//
// Setting `liquidity.dunned_receipt_account`: `latest_reminder` (default) follows the account the latest SENT reminder
// froze (the most recent run whose item for the invoice has left; an unsent run never counts), falling back to the
// invoice's own placement when that reminder froze no account; `invoice` keeps the invoice's own placement (before
// D254). A reminder account archived or edited since follows `liquidity.unpinned_receipt_account`, as the invoice's
// frozen account does. The full forecast (every account) never reads any of it: byte-identical, inputs hash included.
//
// SYNTHETIC BY CONSTRUCTION: every name is invented; the IBANs are the SIX sample QR-IBAN and plain IBAN and invented
// ones with valid check digits.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { documentSnapshotOf } from '../../dist/core/sales/index.js';
import { isMoneyPathSetting, settingDef } from '../../dist/core/settings/index.js';
import { canonicalInputs, gatherFlows, readFlowParams } from '../../dist/core/liquidity/flows.js';
import { mintWorkspace } from '../api/support.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const EUR_TWO = 'CH9300762011623852957'; // invented
const EUR_THREE = 'CH1700999000000654321'; // invented
const EUR_EDITED = 'CH7000999000000123456'; // invented
const BEFORE_CUTOVER = '2026-11-10T09:00:00.000Z';
const RUN_1 = '2026-11-20T09:00:00.000Z';
const RUN_2 = '2026-12-01T09:00:00.000Z';
const RUN_3 = '2026-12-12T09:00:00.000Z';

const DUNNED = 'liquidity.dunned_receipt_account';
const UNPINNED = 'liquidity.unpinned_receipt_account';

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/**
 * One book on a clock the test moves: a CHF QR-IBAN profile (account A on 1020), and two EUR accounts with plain CH
 * IBANs (E1, E2), each on its own ledger. Three settled CHF invoices paid 80, 90 and 100 days late give the pooled
 * delay history an overdue receivable needs to be forecast at all (A40 §4.3).
 */
function world({ key = 'ws', store, ids } = {}) {
  let now = '2026-05-04T09:00:00.000Z';
  const clock = { now: () => now };
  const s = store ?? new SqliteStore({ clock });
  const deps = { store: s, clock, ids: ids ?? sequenceIdGen(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, `Muster Werkstatt ${key} GmbH`, key);
  const call = (action, input = {}) => getAction(action).run(deps, { workspaceId, ...input });
  const setNow = (iso) => {
    now = iso;
    const day = iso.slice(0, 10);
    ok(call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: day, source: 'manual', method: 'daily', idempotencyKey: `fx-${day}` }), 'fx');
  };
  ok(call('vat_seed_defaults', {}), 'vat');
  ok(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    call('set_creditor_profile', {
      creditorName: 'Muster Werkstatt GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'creditor',
  );
  setNow(now);
  const ledger = (number, name) => {
    ok(call('create_account', { number, name, type: 'asset', idempotencyKey: `acc-${number}` }), `account ${number}`);
    return accId(number);
  };
  const bank = (name, iban, currency, ledgerId, k) =>
    ok(call('create_bank_account', { name, iban, currency, ledgerAccountId: ledgerId, idempotencyKey: k }), k).bankAccountId;
  const accounts = {
    A: bank('CHF QR-Konto', QR_IBAN, 'CHF', accId('1020'), 'b-a'),
    E1: bank('EUR Konto', PLAIN_IBAN, 'EUR', ledger('1022', 'Bank EUR'), 'b-e1'),
    E2: bank('EUR Zweitkonto', EUR_TWO, 'EUR', ledger('1023', 'Bank EUR 2'), 'b-e2'),
  };
  const customer = ok(
    call('create_contact', {
      partyRole: 'customer',
      name: `Beispiel Handel ${key} GmbH`,
      address: { street: 'Hauptstrasse', houseNo: '7', zip: '10115', city: 'Berlin', country: 'DE' },
      email: 'buchhaltung@beispiel-handel.example',
      idempotencyKey: `c-${key}`,
    }),
    'contact',
  ).contact.id;
  // The delay history: due 1.6., paid 80, 90 and 100 days late.
  const history = [];
  for (const [i, paidOn] of [['h1', '2026-08-20'], ['h2', '2026-08-30'], ['h3', '2026-09-09']]) {
    const d = ok(
      call('create_document', {
        type: 'invoice',
        contactId: customer,
        currency: 'CHF',
        dueDate: '2026-06-01',
        lines: [{ description: 'Beratung', unitPriceMinor: 10000, taxCode: 'UST81' }],
        idempotencyKey: `${i}-doc`,
      }),
      'history doc',
    ).document.id;
    ok(call('issue_invoice', { invoiceId: d, idempotencyKey: `${i}-issue` }), 'history issue');
    history.push([d, paidOn]);
  }
  for (const [d, paidOn] of history) {
    setNow(`${paidOn}T09:00:00.000Z`);
    ok(
      call('record_payment', {
        direction: 'incoming',
        date: paidOn,
        amountMinor: 10810,
        bankAccountId: accId('1020'),
        intent: 'post_payment',
        counterpartyKind: 'customer',
        counterpartyId: customer,
        allocations: [{ documentId: d, amountMinor: 10810 }],
        idempotencyKey: `${d}-pay`,
      }),
      'history payment',
    );
  }
  const ctx = makeContext(s, { workspaceId, actor: 'studio', clock, ids: deps.ids });
  return { deps, store: s, workspaceId, accId, call, setNow, ledger, bank, accounts, customer, ctx };
}

/** A EUR invoice of 1'200 + 8.1 % VAT due 1.10.2026, issued on the CHF QR-IBAN before the cutover (a v2.3 QRR bill). */
function frozenEurInvoice(w, k) {
  w.setNow(BEFORE_CUTOVER);
  const id = ok(
    w.call('create_document', {
      type: 'invoice',
      contactId: w.customer,
      currency: 'EUR',
      dueDate: '2026-10-01',
      lines: [{ description: 'Restauration Kommode', unitPriceMinor: 120000, taxCode: 'UST81' }],
      idempotencyKey: `${k}-doc`,
    }),
    'create_document',
  ).document.id;
  ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: `${k}-issue` }), 'issue');
  assert.equal(documentSnapshotOf(w.ctx, id).bank.iban, QR_IBAN, 'premise: the invoice froze the CHF QR-IBAN');
  return id;
}

const setting = (w, key, value, k) => ok(w.call('settings_set', { key, value, reason: 'Testfall', idempotencyKey: k }), `${key}=${value}`);

/** Propose and issue a reminder run on the current clock; returns its id. */
function issueRun(w, k) {
  const run = ok(w.call('propose_dunning_run', { idempotencyKey: `${k}-run` }), 'propose');
  ok(w.call('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: `${k}-issue-run` }), 'issue run');
  return run.runId;
}

/** Send a run through a transport that accepts every letter. */
function sendRun(w, runId, k) {
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: `m-${k}` }) };
  ok(w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: `${k}-send` }), 'send');
  const sent = w.store.db.prepare('SELECT sent_at FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(w.workspaceId, runId);
  assert.ok(sent.length > 0 && sent.every((x) => x.sent_at !== null), 'premise: the run left');
}

const heldOf = (w, runId, id) => {
  const raw = w.store.db.prepare('SELECT reminder_account FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, id)
    .reminder_account;
  return raw === null ? null : JSON.parse(raw);
};

const forecast = (w, currency, bankAccountIds) => ok(w.call('liquidity_forecast', { currency, bankAccountIds }), `forecast ${currency}`);
/** Where one document's receipt went: counted (with or without the unknown tag), excluded (with reason), or absent. */
function placeOf(f, ref) {
  const flow = f.flows.find((x) => x.ref === ref);
  if (flow !== undefined) return flow.provenance.includes('account_unknown') ? 'unknown' : 'here';
  const ex = f.excluded.find((x) => x.ref === ref);
  return ex === undefined ? 'absent' : `excluded:${ex.reason}`;
}

/** A EUR invoice frozen on the QR-IBAN, its first reminder issued after the cutover on E1 (mapped) and sent. */
function remindedOnE1(k = 'ws') {
  const w = world({ key: k });
  const id = frozenEurInvoice(w, `${k}-inv`);
  w.setNow(RUN_1);
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E1}`, `${k}-first-map`);
  const run1 = issueRun(w, `${k}-r1`);
  assert.deepEqual(
    [heldOf(w, run1, id).rule, heldOf(w, run1, id).mode, heldOf(w, run1, id).iban, heldOf(w, run1, id).bankAccountId],
    ['cutover', 'currency_account', PLAIN_IBAN, w.accounts.E1],
    'premise (D251 decision 3): the reminder froze the EUR account E1',
  );
  sendRun(w, run1, `${k}-r1`);
  return { w, id, run1 };
}

// --- The setting -------------------------------------------------------------------------------------------------

test('D254: the setting exists, money path, human only, default latest_reminder', () => {
  const w = world();
  const row = ok(w.call('settings_list', {}), 'settings_list').settings.find((x) => x.key === DUNNED);
  assert.ok(row, 'registered');
  assert.equal(row.default, 'latest_reminder');
  assert.equal(row.value, 'latest_reminder');
  const def = settingDef(DUNNED);
  assert.equal(isMoneyPathSetting(def), true);
  assert.equal(def.humanOnly, true);
  assert.equal(def.moneyPath, true);
  assert.deepEqual(def.schema.values, ['latest_reminder', 'invoice']);
});

// --- The cutover case ----------------------------------------------------------------------------------------------

test('D254: a sent reminder on the EUR account after the cutover moves the receipt there; `invoice` keeps the invoice\'s CHF QR-IBAN', () => {
  const { w, id } = remindedOnE1('cut');
  w.setNow(RUN_2);
  // Default `latest_reminder`: the customer was last asked to pay into E1.
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here', 'latest_reminder on E1');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account', 'latest_reminder on E2');
  // `invoice`: the invoice's own frozen account (A, a CHF account), so neither EUR account counts it (before D254).
  setting(w, DUNNED, 'invoice', 'cut-inv');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'excluded:other_account', 'invoice on E1');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account', 'invoice on E2');
  // A later change of the mapping moves nothing: the sent letter named E1.
  setting(w, DUNNED, 'latest_reminder', 'cut-latest');
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E2}`, 'cut-map-e2');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here', 'the mapping moved after the letter left');
});

test('D254: an issued but unsent reminder is ignored: the receipt keeps the invoice\'s placement', () => {
  const w = world({ key: 'unsent' });
  const id = frozenEurInvoice(w, 'unsent-inv');
  w.setNow(RUN_1);
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E1}`, 'unsent-map');
  const run = issueRun(w, 'unsent-r1');
  assert.equal(heldOf(w, run, id).bankAccountId, w.accounts.E1, 'premise: the run froze E1');
  w.setNow(RUN_2);
  for (const value of ['latest_reminder', 'invoice']) {
    setting(w, DUNNED, value, `unsent-${value}`);
    assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'excluded:other_account', `${value}: the letter never left`);
  }
  // A transport whose outcome is unknown (`dispatching`) has not left either. D254 item 6: under
  // `liquidity.unconfirmed_reminder = ignore` it never counts (the behaviour of items 1 to 4); the default `unknown`
  // is held in `d254-reminder-followups.test.mjs`.
  w.store.db.prepare("UPDATE dunning_item SET send_error = 'dispatching' WHERE workspace_id = ? AND run_id = ?").run(w.workspaceId, run);
  setting(w, DUNNED, 'latest_reminder', 'unsent-latest-2');
  setting(w, 'liquidity.unconfirmed_reminder', 'ignore', 'unsent-ignore');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'excluded:other_account', 'dispatching is not sent');
});

test('D254: several runs: only the latest SENT one counts, a later unsent one is ignored', () => {
  const { w, id } = remindedOnE1('multi');
  // Run 2 (level 2) on E2, sent.
  w.setNow(RUN_2);
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E2}`, 'multi-map-e2');
  const run2 = issueRun(w, 'multi-r2');
  assert.equal(heldOf(w, run2, id).bankAccountId, w.accounts.E2, 'premise: run 2 froze E2');
  sendRun(w, run2, 'multi-r2');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'here', 'the latest sent reminder named E2');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'excluded:other_account', 'the earlier one no longer counts');
  // Run 3 (level 3) on E1 again, issued but NOT sent: the customer was last asked for E2.
  w.setNow(RUN_3);
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E1}`, 'multi-map-e1');
  const run3 = issueRun(w, 'multi-r3');
  assert.equal(heldOf(w, run3, id).bankAccountId, w.accounts.E1, 'premise: run 3 froze E1');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'here', 'the unsent run 3 is ignored');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'excluded:other_account');
  // Once run 3 leaves, it is the latest sent one.
  sendRun(w, run3, 'multi-r3');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here', 'run 3 sent: E1');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account');
  // `invoice` ignores every reminder.
  setting(w, DUNNED, 'invoice', 'multi-inv');
  for (const acc of [w.accounts.E1, w.accounts.E2]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'excluded:other_account', `invoice on ${acc}`);
});

// --- A reminder that froze no account ------------------------------------------------------------------------------

test('D254: a sent reminder that froze no account falls back to the invoice\'s own placement', () => {
  // Mode alone: `dunning.reminder_account_after_cutover = frozen` (D232's one source, the invoice's own account).
  const w = world({ key: 'none' });
  const id = frozenEurInvoice(w, 'none-inv');
  w.setNow(RUN_1);
  setting(w, 'dunning.reminder_account_after_cutover', 'frozen', 'none-frozen');
  const run = issueRun(w, 'none-r1');
  assert.deepEqual(heldOf(w, run, id), { v: 1, rule: 'cutover', mode: 'frozen' }, 'premise: the mode alone');
  sendRun(w, run, 'none-r1');
  w.setNow(RUN_2);
  for (const acc of [w.accounts.E1, w.accounts.E2]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'excluded:other_account', `mode alone on ${acc}`);

  // A reason there is no account (`none`): two EUR accounts and no mapping, so D250 does not guess.
  const v = world({ key: 'reason' });
  const vid = frozenEurInvoice(v, 'reason-inv');
  v.setNow(RUN_1);
  const vrun = issueRun(v, 'reason-r1');
  assert.equal(typeof heldOf(v, vrun, vid).none, 'string', 'premise: the reminder froze a reason, no account');
  sendRun(v, vrun, 'reason-r1');
  v.setNow(RUN_2);
  for (const acc of [v.accounts.E1, v.accounts.E2]) assert.equal(placeOf(forecast(v, 'EUR', [acc]), vid), 'excluded:other_account', `reason on ${acc}`);

  // A NULL column (a run issued before D251, or an item D251 decided nothing for) and an unreadable one.
  for (const raw of [null, '{"v":2}']) {
    v.store.db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE workspace_id = ? AND run_id = ?').run(raw, v.workspaceId, vrun);
    for (const acc of [v.accounts.E1, v.accounts.E2]) assert.equal(placeOf(forecast(v, 'EUR', [acc]), vid), 'excluded:other_account', `${raw} on ${acc}`);
  }
});

test('D254: a sent reminder with no account on an unpinned invoice follows liquidity.unpinned_receipt_account', () => {
  // The invoice is issued without a payment part (snapshot bank null), its sent reminder freezes nothing (NULL
  // column): the fallback is the invoice's own placement, which D254 item 2 makes unpinned.
  const { w, id, run1 } = remindedOnE1('fb');
  w.store.db.prepare('UPDATE dunning_item SET reminder_account = NULL WHERE workspace_id = ? AND run_id = ?').run(w.workspaceId, run1);
  const db = w.store.db;
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document_snapshot'").all();
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
  db.prepare("UPDATE document_snapshot SET payload_json = json_set(payload_json, '$.bank', json('null')) WHERE workspace_id = ? AND document_id = ?").run(w.workspaceId, id);
  for (const t of triggers) db.exec(t.sql);
  assert.equal(documentSnapshotOf(w.ctx, id).bank, null, 'premise: issued without a payment part');
  w.setNow(RUN_2);
  for (const acc of [w.accounts.E1, w.accounts.E2]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'unknown', `unknown on ${acc}`);
  setting(w, UNPINNED, 'current', 'fb-current');
  // Today's resolved account: the mapping names E1.
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account');
});

// --- The reminder's account archived or edited since ---------------------------------------------------------------

test('D254: a reminder account archived since: unknown by default, today\'s resolved account under current', () => {
  const { w, id } = remindedOnE1('arch');
  // A third EUR account, so a forecast on one of the two that stay open is a partial one.
  const E3 = w.bank('EUR Drittkonto', EUR_THREE, 'EUR', w.ledger('1024', 'Bank EUR 3'), 'b-e3');
  // E1 archived while the mapping still names it.
  ok(w.call('archive_bank_account', { bankAccountId: w.accounts.E1, idempotencyKey: 'arch-e1' }), 'archive E1');
  w.setNow(RUN_2);
  for (const acc of [w.accounts.E2, E3]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'unknown', `unknown on ${acc}`);
  // `current`, but today's resolve refuses (the mapping names the archived E1): account_unknown under current too.
  setting(w, UNPINNED, 'current', 'arch-current');
  for (const acc of [w.accounts.E2, E3]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'unknown', `refusing resolve on ${acc}`);
  // The mapping now names E2: today's resolved account.
  setting(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts.E2}`, 'arch-map-e2');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'here', 'current: today\'s resolved account E2');
  assert.equal(placeOf(forecast(w, 'EUR', [E3]), id), 'excluded:other_account');
  // Back to `unknown`: tagged again.
  setting(w, UNPINNED, 'unknown', 'arch-unknown');
  for (const acc of [w.accounts.E2, E3]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'unknown', `unknown again on ${acc}`);
});

test('D254: a reminder account whose IBAN was edited since: unknown by default, today\'s resolved account under current', () => {
  const { w, id } = remindedOnE1('edit');
  ok(w.call('update_bank_account', { bankAccountId: w.accounts.E1, iban: EUR_EDITED, idempotencyKey: 'edit-e1' }), 'edit IBAN');
  w.setNow(RUN_2);
  for (const acc of [w.accounts.E1, w.accounts.E2]) assert.equal(placeOf(forecast(w, 'EUR', [acc]), id), 'unknown', `unknown on ${acc}`);
  setting(w, UNPINNED, 'current', 'edit-current');
  // Today: the mapping still names E1 (its new IBAN), so the receipt lands there.
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account');
});

// --- §H-TENANT -----------------------------------------------------------------------------------------------------

test('§H-TENANT: another workspace\'s sent reminder for the same document id is never read', () => {
  const { w, id } = remindedOnE1('mine');
  // A second book in the same database, with its own run, sent, whose item carries THIS book's document id and
  // names this book's E2. Were the reminder read unscoped, the receipt would move to E2.
  const db = w.store.db;
  const other = ok(getAction('create_workspace').run(w.deps, { name: 'Andere Werkstatt AG', idempotencyKey: 'other' }), 'other').workspaceId;
  db.prepare("INSERT INTO dunning_run (id, workspace_id, run_date, status, created_by, created_at, issued_at, sent_at) VALUES ('dr_other', ?, '2026-11-30', 'sent', 'studio', '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z')").run(other);
  db.prepare(
    `INSERT INTO dunning_item (id, workspace_id, run_id, document_id, debtor_id, level, currency, overdue_minor, days_overdue, sent_at, reminder_account)
     VALUES ('di_other', ?, 'dr_other', ?, 'ct_other', 2, 'EUR', 129720, 60, '2026-11-30T09:00:00.000Z', ?)`,
  ).run(other, id, JSON.stringify({ v: 1, rule: 'cutover', mode: 'currency_account', iban: EUR_TWO, bankAccountId: w.accounts.E2, from: 'bank_account', referenceType: 'SCOR', reference: null }));
  w.setNow(RUN_2);
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E1]), id), 'here', 'this book\'s own sent reminder (E1) counts');
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account', 'the other book\'s row is never read');
  // An item of THIS book pointing at the other book's (later, sent) run is never joined across books either.
  db.prepare("UPDATE dunning_item SET workspace_id = ? WHERE id = 'di_other'").run(w.workspaceId);
  assert.equal(placeOf(forecast(w, 'EUR', [w.accounts.E2]), id), 'excluded:other_account', 'the run is the other book\'s: never joined');
});

// --- The full forecast ---------------------------------------------------------------------------------------------

test('D254: the full forecast (every account) is byte-identical, inputs hash included, under every value of both settings', () => {
  const { w, id } = remindedOnE1('full');
  w.setNow(RUN_2);
  const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  const hashOf = (bankAccountIds) => {
    const params = readFlowParams(ctx, { currency: 'EUR', ...(bankAccountIds ? { bankAccountIds } : {}) });
    return canonicalInputs(gatherFlows(ctx, params), { floor: 0 });
  };
  const base = { full: forecast(w, 'EUR', undefined), all: forecast(w, 'EUR', [w.accounts.E1, w.accounts.E2]), hash: hashOf(undefined), hashAll: hashOf([w.accounts.E1, w.accounts.E2]) };
  assert.equal(placeOf(base.full, id), 'here', 'premise: the dunned receipt is counted on the full forecast');
  assert.equal(base.full.assumptions.accountUnknown.count, 0);
  let n = 0;
  for (const dunned of ['latest_reminder', 'invoice']) {
    for (const unpinned of ['unknown', 'current']) {
      setting(w, DUNNED, dunned, `full-d-${n}`);
      setting(w, UNPINNED, unpinned, `full-u-${n}`);
      n += 1;
      const label = `${dunned}/${unpinned}`;
      assert.equal(JSON.stringify(forecast(w, 'EUR', undefined)), JSON.stringify(base.full), `${label}: the full forecast`);
      assert.equal(JSON.stringify(forecast(w, 'EUR', [w.accounts.E1, w.accounts.E2])), JSON.stringify(base.all), `${label}: naming every account`);
      assert.deepEqual(hashOf(undefined), base.hash, `${label}: the inputs hash`);
      assert.deepEqual(hashOf([w.accounts.E1, w.accounts.E2]), base.hashAll, `${label}: the inputs hash naming every account`);
    }
  }
});
