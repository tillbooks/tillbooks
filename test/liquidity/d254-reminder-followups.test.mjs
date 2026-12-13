// @ts-nocheck
// D254 items 5 to 8 (owner, 27.11.2026, after the critic of items 1 to 4).
//
//  5. `liquidity.reminder_counts_when`: which reminder letters count for `liquidity.dunned_receipt_account`.
//     `sent_or_posted` (default: emailed, or marked posted by a person through `mark_dunning_letter_posted`),
//     `issued` (every issued letter), `emailed_only`.
//  6. `liquidity.unconfirmed_reminder`: a letter still `dispatching` (its email outcome unknown). `unknown` (default:
//     when it is later than every counted letter and names another account than the receipt lands on without it,
//     the receipt is counted and tagged `account_unknown`), `sent` (counted as sent), `ignore` (never counted).
//  7. `liquidity.latest_reminder_by`: `sent_at` (default: the letter the customer received last, by the day it was
//     emailed or posted), `run_date` (the latest run date, before).
//  8. `liquidity.plan_unknown_receipts`: a payment plan for chosen accounts names the receipts it cannot place, their
//     count and sum; under `exclude` (default) it does not rely on them, under `include` it does (before D254). The
//     critic's probe: a paying account of 10'000, a 15'000 bill due 13.08 and a 21'620 receipt of unknown account.
//
// The full forecast (every account) is byte-identical, inputs hash included, under every value of every key; reads
// write nothing; §H-TENANT on every row the new rules read.
//
// SYNTHETIC BY CONSTRUCTION: every name is invented; the IBANs are the SIX sample QR-IBAN and plain IBAN and invented
// ones with valid check digits.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { makeContext } from '../../dist/core/context.js';
import { documentSnapshotOf } from '../../dist/core/sales/index.js';
import { isMoneyPathSetting, settingDef } from '../../dist/core/settings/index.js';
import { canonicalInputs, gatherFlows, readFlowParams } from '../../dist/core/liquidity/flows.js';
import { asSeparateRequest } from '../../dist/core/time/day.js';
import { mintWorkspace } from '../api/support.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const EUR_TWO = 'CH9300762011623852957'; // invented
const CHF_PLAIN = 'CH7000999000000123456'; // invented
const BEFORE_CUTOVER = '2026-11-10T09:00:00.000Z';
const RUN_1 = '2026-11-20T09:00:00.000Z';
const RUN_2 = '2026-12-01T09:00:00.000Z';
const LATER = '2026-12-04T09:00:00.000Z';

const COUNTS = 'liquidity.reminder_counts_when';
const UNCONFIRMED = 'liquidity.unconfirmed_reminder';
const LATEST = 'liquidity.latest_reminder_by';
const PLAN = 'liquidity.plan_unknown_receipts';
const DUNNED = 'liquidity.dunned_receipt_account';
const UNPINNED = 'liquidity.unpinned_receipt_account';

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/**
 * The reminder world (the `dunned-receipt-account` suite's): a CHF QR-IBAN profile (account A on 1020) and two EUR
 * accounts with plain CH IBANs (E1, E2), each on its own ledger; a pooled delay history so an overdue receivable is
 * forecast at all; and a EUR invoice issued on the CHF QR-IBAN before the cutover, so its own placement (A) is on
 * neither EUR account and a reminder after the cutover names a EUR account (D251 decision 3).
 */
function world(key) {
  let now = '2026-05-04T09:00:00.000Z';
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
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
  setNow(BEFORE_CUTOVER);
  const id = ok(
    call('create_document', {
      type: 'invoice',
      contactId: customer,
      currency: 'EUR',
      dueDate: '2026-10-01',
      lines: [{ description: 'Restauration Kommode', unitPriceMinor: 120000, taxCode: 'UST81' }],
      idempotencyKey: `${key}-inv-doc`,
    }),
    'create_document',
  ).document.id;
  ok(call('issue_invoice', { invoiceId: id, idempotencyKey: `${key}-inv-issue` }), 'issue');
  const ctx = makeContext(store, { workspaceId, actor: 'studio', clock, ids: deps.ids });
  assert.equal(documentSnapshotOf(ctx, id).bank.iban, QR_IBAN, 'premise: the invoice froze the CHF QR-IBAN');
  return { deps, store, workspaceId, accId, call, setNow, accounts, customer, id, ctx };
}

const setting = (w, key, value, k) => ok(w.call('settings_set', { key, value, reason: 'Testfall', idempotencyKey: k }), `${key}=${value}`);
let keySeq = 0;
const set = (w, key, value) => setting(w, key, value, `s-${(keySeq += 1)}`);

/** Propose and issue a reminder run on the current clock, naming the EUR account `on` (the mapping); returns its id. */
function issueRun(w, on, k) {
  set(w, 'invoices.bank_account_by_currency', `EUR=${w.accounts[on]}`);
  const run = ok(w.call('propose_dunning_run', { idempotencyKey: `${k}-run` }), 'propose');
  ok(w.call('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: `${k}-issue-run` }), 'issue run');
  const held = JSON.parse(w.store.db.prepare('SELECT reminder_account FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, run.runId, w.id).reminder_account);
  assert.equal(held.bankAccountId, w.accounts[on], `premise: run ${k} froze ${on}`);
  return run.runId;
}

function emailRun(w, runId, k) {
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: `m-${k}` }) };
  ok(w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: `${k}-send` }), 'send');
  delete w.deps.emailRelay;
}

function postRun(w, runId, postedOn, k) {
  return ok(w.call('mark_dunning_letter_posted', { runId, debtorId: w.customer, postedOn, idempotencyKey: `${k}-post` }), 'post');
}

/**
 * The run's letter as an email whose outcome is unknown, set by a raw UPDATE: a marker with NO "attempted" audit row
 * (a book from before D251, or a row the attempt never wrote). Its attempt time is unknown.
 */
function dispatchingRun(w, runId) {
  w.store.db.prepare("UPDATE dunning_item SET send_error = 'dispatching' WHERE workspace_id = ? AND run_id = ? AND sent_at IS NULL").run(w.workspaceId, runId);
}

/** The real path: `send_dunning_run` through a relay that THROWS (A11's m-1 marker and D251's attempted row). */
function throwingSend(w, runId, k) {
  w.deps.emailRelay = { send: () => { throw new Error('relay lost'); } };
  try {
    w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: `${k}-send` });
  } catch {
    // The transport's own error reaches the caller.
  }
  delete w.deps.emailRelay;
  const row = w.store.db.prepare('SELECT id, send_error FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, w.id);
  assert.equal(row.send_error, 'dispatching', `premise: run ${k} is dispatching`);
  return row.id;
}

/** A send the relay refused (`ok:false`): the attempted row is written, the marker cleared. */
function refusedSend(w, runId, k) {
  w.deps.emailRelay = { send: () => ({ ok: false, reason: 'smtp_down' }) };
  w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: `${k}-send` });
  delete w.deps.emailRelay;
}

const forecast = (w, bankAccountIds) => ok(w.call('liquidity_forecast', { currency: 'EUR', bankAccountIds }), 'forecast');
function placeOf(f, ref) {
  const flow = f.flows.find((x) => x.ref === ref);
  if (flow !== undefined) return flow.provenance.includes('account_unknown') ? 'unknown' : 'here';
  const ex = f.excluded.find((x) => x.ref === ref);
  return ex === undefined ? 'absent' : `excluded:${ex.reason}`;
}
/** Where the receipt lands on E1 and on E2. */
const where = (w) => [placeOf(forecast(w, [w.accounts.E1]), w.id), placeOf(forecast(w, [w.accounts.E2]), w.id)];
const ON_E1 = ['here', 'excluded:other_account'];
const ON_E2 = ['excluded:other_account', 'here'];
const ON_INVOICE = ['excluded:other_account', 'excluded:other_account'];
const UNKNOWN = ['unknown', 'unknown'];

// --- The settings ---------------------------------------------------------------------------------------------------

test('D254 items 5 to 8: the four keys exist, money path, human only, with their defaults and values', () => {
  const w = world('keys');
  const rows = ok(w.call('settings_list', {}), 'settings_list').settings;
  for (const [key, dflt, values] of [
    [COUNTS, 'sent_or_posted', ['sent_or_posted', 'issued', 'emailed_only']],
    [UNCONFIRMED, 'unknown', ['unknown', 'sent', 'ignore']],
    [LATEST, 'sent_at', ['sent_at', 'run_date']],
    [PLAN, 'exclude', ['exclude', 'include']],
  ]) {
    const row = rows.find((x) => x.key === key);
    assert.ok(row, `${key} registered`);
    assert.equal(row.default, dflt);
    assert.equal(row.value, dflt);
    const def = settingDef(key);
    assert.equal(isMoneyPathSetting(def), true, `${key} money path`);
    assert.equal(def.humanOnly, true, `${key} human only`);
    assert.deepEqual(def.schema.values, values);
  }
  // Human only: an agent's settings_set only proposes it.
  const agent = getAction('settings_set').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, key: PLAN, value: 'include', reason: 'Testfall', idempotencyKey: 'agent-plan' });
  assert.notEqual(agent.ok === true && agent.drafted !== true && agent.proposed !== true, true, `an agent set ${PLAN}: ${JSON.stringify(agent)}`);
  assert.equal(ok(w.call('settings_get', { key: PLAN }), 'get').setting.value, 'exclude', 'the agent changed nothing');
});

test('D254 nit: the dunned-receipt description says an archived or edited reminder account follows liquidity.unpinned_receipt_account', () => {
  const def = settingDef(DUNNED);
  assert.match(def.description.en, /archived or edited.*liquidity\.unpinned_receipt_account/);
  assert.match(def.description['de-CH'], /archiviertes oder geändertes.*liquidity\.unpinned_receipt_account/);
});

// --- Item 5: posted reminders ---------------------------------------------------------------------------------------

test('D254 item 5: a letter marked posted counts under sent_or_posted and issued, not under emailed_only', () => {
  const w = world('posted');
  w.setNow(RUN_1);
  const run = issueRun(w, 'E1', 'r1');
  // Issued, not sent: only `issued` counts it.
  assert.deepEqual(where(w), ON_INVOICE, 'sent_or_posted: an issued letter nobody sent does not count');
  set(w, COUNTS, 'issued');
  assert.deepEqual(where(w), ON_E1, 'issued: every issued letter counts');
  set(w, COUNTS, 'emailed_only');
  assert.deepEqual(where(w), ON_INVOICE);
  // A person mailed it.
  w.setNow(RUN_2);
  postRun(w, run, '2026-11-21', 'r1');
  assert.deepEqual(where(w), ON_INVOICE, 'emailed_only: a posted letter does not count');
  set(w, COUNTS, 'sent_or_posted');
  assert.deepEqual(where(w), ON_E1, 'sent_or_posted (default): the posted letter counts');
  set(w, COUNTS, 'issued');
  assert.deepEqual(where(w), ON_E1);
});

test('D254 item 5: an emailed letter counts under every value', () => {
  const w = world('emailed');
  w.setNow(RUN_1);
  emailRun(w, issueRun(w, 'E1', 'r1'), 'r1');
  w.setNow(RUN_2);
  for (const v of ['sent_or_posted', 'issued', 'emailed_only']) {
    set(w, COUNTS, v);
    assert.deepEqual(where(w), ON_E1, v);
  }
});

// --- Item 6: an unknown send outcome --------------------------------------------------------------------------------

test('D254 item 6: a dispatching letter naming another account than the invoice: unknown (default), sent, ignore', () => {
  const w = world('dispatching');
  w.setNow(RUN_1);
  dispatchingRun(w, issueRun(w, 'E1', 'r1'));
  w.setNow(RUN_2);
  assert.deepEqual(where(w), UNKNOWN, 'unknown (default): counted on the chosen account and tagged');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E1, 'sent: as the dunning module treats it');
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_INVOICE, 'ignore: the behaviour of items 1 to 4');
});

test('D254 item 6: against an earlier SENT letter: unknown only when the dispatching one names another account', () => {
  const w = world('dispatching-2');
  w.setNow(RUN_1);
  emailRun(w, issueRun(w, 'E1', 'r1'), 'r1');
  // A later letter, also on E1, outcome unknown: whichever letter the customer holds, it names E1.
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E1', 'r2');
  dispatchingRun(w, run2);
  assert.deepEqual(where(w), ON_E1, 'the same account: no doubt');
  // The same later letter naming E2 instead: the customer holds E1's letter or E2's.
  w.store.db
    .prepare("UPDATE dunning_item SET reminder_account = json_set(reminder_account, '$.iban', ?, '$.bankAccountId', ?) WHERE workspace_id = ? AND run_id = ?")
    .run(EUR_TWO, w.accounts.E2, w.workspaceId, run2);
  assert.deepEqual(where(w), UNKNOWN, 'another account: counted and tagged');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2);
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_E1);
});

test('D254 item 6: a dispatching letter attempted before the latest counted one changes nothing', () => {
  const w = world('dispatching-old');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E2', 'r1');
  throwingSend(w, run1, 'r1'); // attempted on 20.11
  w.setNow(RUN_2);
  emailRun(w, issueRun(w, 'E1', 'r2'), 'r2'); // emailed on 01.12
  assert.deepEqual(where(w), ON_E1, 'the later sent letter is the one the customer holds last');
});

test('D254 item 6 x 7, the critic\'s repro: a dispatching letter is ordered by when its email was attempted, not by its letter date', () => {
  const w = world('dispatching-late');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1'); // L1, letter date 20.11, on E1
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E2', 'r2'); // L2, letter date 01.12, on E2
  w.setNow('2026-12-03T09:00:00.000Z');
  emailRun(w, run1, 'r1'); // L1 emailed 03.12
  w.setNow(LATER);
  const item = throwingSend(w, run2, 'r2'); // L2 attempted 04.12, the relay threw
  const attempted = w.store.db
    .prepare("SELECT at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action = ?")
    .get(w.workspaceId, item, `reminder_account_attempted: ${run2} bank_account:${w.accounts.E2}`);
  assert.equal(attempted?.at, LATER, 'premise: the attempted audit row is dated 04.12');
  // L2's letter date (01.12) is before L1's email (03.12), but its email was attempted after it.
  assert.deepEqual(where(w), UNKNOWN, 'unknown + sent_at (default): the customer may hold L2 (E2) or L1 (E1)');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2, 'sent + sent_at: L2 went out last, on E2');
  set(w, LATEST, 'run_date');
  assert.deepEqual(where(w), ON_E2, 'sent + run_date: L2 is the latest run');
  set(w, UNCONFIRMED, 'unknown');
  assert.deepEqual(where(w), UNKNOWN, 'unknown + run_date');
});

test('D254 item 6 x 7: a dispatching letter with no attempted row counts as possibly the latest, never by its letter date', () => {
  const w = world('dispatching-norow');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E2', 'r1');
  dispatchingRun(w, run1); // the marker alone: when its email was attempted is unknown
  w.setNow(RUN_2);
  emailRun(w, issueRun(w, 'E1', 'r2'), 'r2');
  assert.deepEqual(where(w), UNKNOWN, 'unknown: it may have gone out after the 01.12 email');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2, 'sent: it counts as the latest letter');
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_E1);
});

test('D254 item 6 x 7: an attempted row older than a refused send of the same letter does not date the throwing retry', () => {
  const w = world('dispatching-retry');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E2', 'r1');
  refusedSend(w, run1, 'r1a'); // 20.11: attempted (the row is written once per item, run and account), refused
  w.setNow(RUN_2);
  emailRun(w, issueRun(w, 'E1', 'r2'), 'r2'); // 01.12: L2 emailed on E1
  w.setNow(LATER);
  throwingSend(w, run1, 'r1b'); // 04.12: the retry of L1 throws; no new attempted row
  const rows = w.store.db
    .prepare("SELECT at FROM audit_log WHERE workspace_id = ? AND action LIKE 'reminder_account_attempted: %' AND action LIKE ?")
    .all(w.workspaceId, `%${run1}%`);
  assert.deepEqual(rows.map((r) => r.at), [RUN_1], 'premise: the only attempted row is the first attempt');
  assert.deepEqual(where(w), UNKNOWN, 'the retry may have gone out after the 01.12 email');
});

// --- Item 7: the latest by when it went out ------------------------------------------------------------------------

test('D254 item 7: the letter the customer received last: by send day (default) or by run date', () => {
  const w = world('latest');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1'); // level 1 on E1, not sent yet
  w.setNow(RUN_2);
  emailRun(w, issueRun(w, 'E2', 'r2'), 'r2'); // level 2 on E2, emailed on 01.12
  assert.deepEqual(where(w), ON_E2, 'premise: only the level-2 letter has left');
  // The level-1 letter goes out by post on 03.12, after the level-2 email: the customer received E1's letter last.
  w.setNow(LATER);
  postRun(w, run1, '2026-12-03', 'r1');
  assert.deepEqual(where(w), ON_E1, 'sent_at (default): the letter that went out last');
  set(w, LATEST, 'run_date');
  assert.deepEqual(where(w), ON_E2, 'run_date: the latest run, the behaviour before');
});

test('D254 item 7: a posting recorded late counts by the day it went into the post, not the day it was recorded', () => {
  const w = world('latest-day');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E2', 'r2');
  // The level-2 letter emailed on 03.12; the level-1 letter posted on 21.11 but recorded only on 04.12.
  w.setNow('2026-12-03T09:00:00.000Z');
  emailRun(w, run2, 'r2');
  w.setNow(LATER);
  postRun(w, run1, '2026-11-21', 'r1');
  assert.deepEqual(where(w), ON_E2, 'the email of 03.12 is later than the posting of 21.11');
});

// --- Critic round 2 and the owner's answers of 28.11.2026 -----------------------------------------------------------

/**
 * L2's email is on the wire when a person marks it posted on `postedOn` (at `postAt`); the relay then confirms it at
 * `deliveredAt`: the `sent` dispatch row and the `delivered_after_posting` audit row exist, `sent_at` stays the posting's.
 */
function postWhileOnTheWire(w, runId, { postedOn, postAt, deliveredAt }, k) {
  let posted = null;
  w.deps.emailRelay = {
    send: () => {
      w.setNow(postAt);
      // The posting is a SECOND request (another seat, its own act), not a part of the send act (D269).
      posted = asSeparateRequest(() => postRun(w, runId, postedOn, k));
      w.setNow(deliveredAt);
      return { ok: true, messageId: `m-${k}` };
    },
  };
  ok(w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: `${k}-send` }), 'send');
  delete w.deps.emailRelay;
  assert.ok(posted, 'premise: the letter was posted while its email was on the wire');
  const item = w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, w.id).id;
  const late = w.store.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action = 'delivered_after_posting'")
    .get(w.workspaceId, item).n;
  assert.equal(late, 1, 'premise: the late email is on the audit trail');
}

/** The round-1 world: L1 issued 20.11 on E1, L2 issued 01.12 on E2, L1 emailed 03.12. Returns both run ids. */
function twoLetters(key) {
  const w = world(key);
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E2', 'r2');
  w.setNow('2026-12-03T09:00:00.000Z');
  emailRun(w, run1, 'r1');
  return { w, run1, run2 };
}

test('D254 critic r2 MAJOR, repro 1: under emailed_only a letter posted while its email was on the wire is unconfirmed, never dropped', () => {
  const { w, run2 } = twoLetters('r2-repro-1');
  set(w, COUNTS, 'emailed_only');
  w.setNow(LATER);
  throwingSend(w, run2, 'r2'); // L2 attempted 04.12, the relay threw
  assert.deepEqual(where(w), UNKNOWN, 'premise: the dispatching L2 is unconfirmed');
  w.setNow('2026-12-05T09:00:00.000Z');
  postRun(w, run2, '2026-12-04', 'r2');
  assert.deepEqual(where(w), UNKNOWN, 'emailed_only + unknown: L2\'s email of 04.12 may have reached the customer after L1\'s of 03.12');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2, 'emailed_only + sent: the attempted email counts as sent, and it is the latest');
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_E1, 'emailed_only + ignore: only L1 was emailed for sure');
  // The default counts the posting itself (04.12, later than L1's email).
  set(w, COUNTS, 'sent_or_posted');
  set(w, UNCONFIRMED, 'unknown');
  assert.deepEqual(where(w), ON_E2, 'sent_or_posted: L2 went into the post on 04.12, after L1\'s email');
});

test('D254 critic r2 MAJOR, repro 2: under emailed_only a posted letter the relay then confirmed counts by that email, untagged', () => {
  const { w, run2 } = twoLetters('r2-repro-2');
  set(w, COUNTS, 'emailed_only');
  postWhileOnTheWire(w, run2, { postedOn: '2026-12-04', postAt: LATER, deliveredAt: '2026-12-05T09:00:00.000Z' }, 'r2');
  for (const v of ['unknown', 'sent', 'ignore']) {
    set(w, UNCONFIRMED, v);
    assert.deepEqual(where(w), ON_E2, `emailed_only + ${v}: L2 was emailed on 05.12, after L1 on 03.12`);
  }
});

test('D254 owner B (28.11.2026): a later email attempt of a letter posted with an earlier date still counts as possibly the latest', () => {
  const { w, run2 } = twoLetters('r2-owner-b');
  w.setNow(LATER);
  throwingSend(w, run2, 'r2'); // L2 attempted 04.12
  postRun(w, run2, '2026-12-02', 'r2'); // ... and marked posted with 02.12, before L1's email of 03.12
  assert.deepEqual(where(w), UNKNOWN, 'unknown (default): the posting date does not cut off the later attempt');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2, 'sent: the attempt of 04.12 is the latest letter');
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_E1, 'ignore: L2 counts by its posting of 02.12, L1\'s email of 03.12 is later');
});

test('D254 owner B: a letter posted with an earlier date and then confirmed by email counts by the later of the two', () => {
  const { w, run2 } = twoLetters('r2-owner-b-2');
  postWhileOnTheWire(w, run2, { postedOn: '2026-12-02', postAt: LATER, deliveredAt: '2026-12-05T09:00:00.000Z' }, 'r2');
  for (const v of ['sent_or_posted', 'issued', 'emailed_only']) {
    set(w, COUNTS, v);
    assert.deepEqual(where(w), ON_E2, `${v}: the email of 05.12 is the letter the customer received last`);
  }
  set(w, LATEST, 'run_date');
  assert.deepEqual(where(w), ON_E2, 'run_date: L2 is the latest run');
});

test('D254 owner B: a letter posted with no email on the wire is never unconfirmed', () => {
  const { w, run2 } = twoLetters('r2-owner-b-3');
  w.setNow(LATER);
  refusedSend(w, run2, 'r2'); // attempted and refused (ok:false): nothing left by email
  postRun(w, run2, '2026-12-02', 'r2');
  assert.deepEqual(where(w), ON_E1, 'sent_or_posted: the posting of 02.12 is before L1\'s email of 03.12');
  set(w, COUNTS, 'emailed_only');
  assert.deepEqual(where(w), ON_E1, 'emailed_only: L2 was never emailed');
});

test('D254 critic r2 MAJOR: an email on the wire at the posting that the relay then refused settles it as not emailed', () => {
  const { w, run2 } = twoLetters('r2-refused-late');
  set(w, COUNTS, 'emailed_only');
  w.deps.emailRelay = {
    send: () => {
      w.setNow(LATER);
      asSeparateRequest(() => postRun(w, run2, '2026-12-04', 'r2')); // a second request, its own act (D269)
      w.setNow('2026-12-05T09:00:00.000Z');
      return { ok: false, reason: 'smtp_down' };
    },
  };
  w.call('send_dunning_run', { runId: run2, confirmed: true, idempotencyKey: 'r2-send' });
  delete w.deps.emailRelay;
  assert.deepEqual(where(w), ON_E1, 'the failed record after the posting says the email never left');
});

test('D254 critic r2 MAJOR: a letter posted while dispatching with no attempted row: its email began before the posting was recorded', () => {
  const w = world('r2-bound');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E2', 'r2');
  dispatchingRun(w, run2); // L2's email on the wire, no attempted row dates it
  w.setNow('2026-12-02T09:00:00.000Z');
  postRun(w, run2, '2026-12-02', 'r2'); // posted and recorded on 02.12: the email began before that
  set(w, COUNTS, 'emailed_only');
  assert.deepEqual(where(w), UNKNOWN, 'premise: nothing else was emailed, L2\'s email may have arrived');
  w.setNow('2026-12-03T09:00:00.000Z');
  emailRun(w, run1, 'r1'); // L1 emailed on 03.12, after the posting was recorded
  assert.deepEqual(where(w), ON_E1, 'L1\'s email is later than any moment L2\'s email could have started');
});

test('D254 critic r2 MINOR 2 (PROBE 5): under issued a dispatching letter with no attempted row is unconfirmed, never the definite latest', () => {
  const w = world('r2-probe-5');
  w.setNow(RUN_1);
  dispatchingRun(w, issueRun(w, 'E2', 'r1')); // L1 issued 20.11 on E2, dispatching, no attempted row
  w.setNow(RUN_2);
  issueRun(w, 'E1', 'r2'); // L2 issued 01.12 on E1
  set(w, COUNTS, 'issued');
  assert.deepEqual(where(w), UNKNOWN, 'issued + unknown: L2 is the latest letter issued, L1\'s email may have gone out later');
  set(w, UNCONFIRMED, 'sent');
  assert.deepEqual(where(w), ON_E2, 'issued + sent: L1\'s email counts as sent, possibly after L2');
  set(w, UNCONFIRMED, 'ignore');
  assert.deepEqual(where(w), ON_E1, 'issued + ignore: L1 counts by its letter date');
});

test('D254 critic r2 MINOR 5: the forecast reads a send day in the book\'s time.zone, not a fixed Europe/Zurich', () => {
  const w = world('r2-zone');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  const run2 = issueRun(w, 'E2', 'r2');
  // L2 (E2) emailed at 23:30 UTC on 02.12, 00:30 on 03.12 in Zurich; L1 (E1) posted on 02.12, recorded on 03.12.
  w.setNow('2026-12-02T23:30:00.000Z');
  emailRun(w, run2, 'r2');
  w.setNow('2026-12-03T10:00:00.000Z');
  postRun(w, run1, '2026-12-02', 'r1');
  assert.deepEqual(where(w), ON_E2, 'Europe/Zurich (default): L2 went out on 03.12, after L1\'s posting day');
  set(w, 'time.zone', 'UTC');
  assert.deepEqual(where(w), ON_E1, 'UTC: both on 02.12, and L1 was recorded later');
});

// --- §H-TENANT, reads write nothing, and the full forecast ---------------------------------------------------------

test('§H-TENANT: another workspace\'s posting row naming this book\'s item is never read as this book\'s posting', () => {
  const w = world('tenant');
  w.setNow(RUN_1);
  const run = issueRun(w, 'E1', 'r1');
  emailRun(w, run, 'r1');
  set(w, COUNTS, 'emailed_only');
  w.setNow(RUN_2);
  assert.deepEqual(where(w), ON_E1, 'premise: the emailed letter counts');
  const other = ok(getAction('create_workspace').run(w.deps, { name: 'Andere Werkstatt AG', idempotencyKey: 'other' }), 'other').workspaceId;
  const itemId = w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, run).id;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare("INSERT INTO dunning_posting (id, workspace_id, run_id, item_id, posted_on, recorded_by, recorded_at) VALUES ('dpost_other', ?, ?, ?, '2026-11-20', 'studio', ?)")
    .run(other, run, itemId, RUN_1);
  w.store.db.pragma('foreign_keys = ON');
  // Read unscoped, the letter would be a posted one, which emailed_only does not count.
  assert.deepEqual(where(w), ON_E1, 'the other book\'s row is never joined');
});

/**
 * Critic r3 (required): the case above cannot bite, because its letter was emailed and counts either way. Here the
 * letter is issued and NEVER sent, so only a posting could make it count: a posting row of ANOTHER workspace naming
 * this book's item id must not. Read scoped, the receipt keeps the invoice's own placement (on neither EUR account);
 * with the `p.workspace_id = i.workspace_id` filter dropped from the posting join in `flows.ts`, the foreign posting
 * would count and move the receipt onto E1, the account the reminder named.
 */
test('§H-TENANT, biting: another workspace\'s posting row never makes this book\'s UNSENT letter count', () => {
  const w = world('tenant-unsent');
  w.setNow(RUN_1);
  const run = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  assert.deepEqual(where(w), ON_INVOICE, 'premise: an issued, unsent letter does not count (sent_or_posted, the default)');
  const other = ok(getAction('create_workspace').run(w.deps, { name: 'Fremde Werkstatt AG', idempotencyKey: 'other-unsent' }), 'other').workspaceId;
  const itemId = w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, run).id;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare("INSERT INTO dunning_posting (id, workspace_id, run_id, item_id, posted_on, recorded_by, recorded_at) VALUES ('dpost_foreign', ?, ?, ?, '2026-11-21', 'studio', ?)")
    .run(other, run, itemId, RUN_1);
  w.store.db.pragma('foreign_keys = ON');
  assert.deepEqual(where(w), ON_INVOICE, 'the foreign posting is never joined: the letter still has not left');
});

const tableCounts = (w) =>
  JSON.stringify(
    w.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(({ name }) => [name, w.store.db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]),
  );

test('D254 items 5 to 8: the full forecast is byte-identical, inputs hash included, under every value of every key, and reads write nothing', () => {
  const w = world('full');
  w.setNow(RUN_1);
  const run1 = issueRun(w, 'E1', 'r1');
  w.setNow(RUN_2);
  throwingSend(w, issueRun(w, 'E2', 'r2'), 'r2');
  w.setNow(LATER);
  postRun(w, run1, '2026-12-03', 'r1');
  const hashOf = (bankAccountIds) => {
    const params = readFlowParams(w.ctx, { currency: 'EUR', ...(bankAccountIds ? { bankAccountIds } : {}) });
    return canonicalInputs(gatherFlows(w.ctx, params), { floor: 0 });
  };
  const all = [w.accounts.E1, w.accounts.E2];
  const base = { full: forecast(w, undefined), all: forecast(w, all), hash: hashOf(undefined), hashAll: hashOf(all) };
  assert.equal(placeOf(base.full, w.id), 'here', 'premise: the dunned receipt is counted on the full forecast');
  for (const counts of ['sent_or_posted', 'issued', 'emailed_only']) {
    for (const unconfirmed of ['unknown', 'sent', 'ignore']) {
      for (const latest of ['sent_at', 'run_date']) {
        for (const plan of ['exclude', 'include']) {
          set(w, COUNTS, counts);
          set(w, UNCONFIRMED, unconfirmed);
          set(w, LATEST, latest);
          set(w, PLAN, plan);
          const label = `${counts}/${unconfirmed}/${latest}/${plan}`;
          const before = tableCounts(w);
          assert.equal(JSON.stringify(forecast(w, undefined)), JSON.stringify(base.full), `${label}: the full forecast`);
          assert.equal(JSON.stringify(forecast(w, all)), JSON.stringify(base.all), `${label}: naming every account`);
          assert.deepEqual(hashOf(undefined), base.hash, `${label}: the inputs hash`);
          assert.deepEqual(hashOf(all), base.hashAll, `${label}: the inputs hash naming every account`);
          // A partial forecast is a read too.
          forecast(w, [w.accounts.E1]);
          assert.equal(tableCounts(w), before, `${label}: a forecast wrote a row`);
        }
      }
    }
  }
});

// --- Item 8: the payment plan --------------------------------------------------------------------------------------

/**
 * The critic's probe: two CHF accounts, A (the profile QR-IBAN) and B (plain, the paying account, 10'000 on it), a
 * 15'000 bill due 13.08.2026, and a 21'620 receipt (20'000 + 8.1 % VAT, due 05.08) whose landing account is unknown
 * (an invoice issued before S1a, no snapshot: `liquidity.unpinned_receipt_account` = unknown tags it).
 */
function probe(key = 'probe') {
  const at = '2026-07-16T09:00:00.000Z';
  const deps = { store: new SqliteStore({ clock: fixedClock(at) }), clock: fixedClock(at), ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, `Muster Plan ${key} GmbH`, key);
  const call = (action, input = {}) => getAction(action).run(deps, { workspaceId, ...input });
  ok(call('vat_seed_defaults', {}), 'vat');
  ok(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    call('set_creditor_profile', {
      creditorName: 'Muster Plan GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'creditor',
  );
  ok(call('create_account', { number: '1021', name: 'Bank CHF 2', type: 'asset', idempotencyKey: 'acc-1021' }), 'ledger');
  const A = ok(call('create_bank_account', { name: 'CHF QR-Konto', iban: QR_IBAN, currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'b-a' }), 'A').bankAccountId;
  const B = ok(call('create_bank_account', { name: 'CHF Zahlkonto', iban: CHF_PLAIN, currency: 'CHF', ledgerAccountId: accId('1021'), idempotencyKey: 'b-b' }), 'B').bankAccountId;
  ok(
    call('post_entry', {
      date: '2026-07-01',
      source: 'manual',
      idempotencyKey: 'capital',
      lines: [
        { account: accId('1021'), debit: 1_000_000 },
        { account: accId('2800'), credit: 1_000_000 },
      ],
    }),
    'opening',
  );
  const customer = ok(call('create_contact', { partyRole: 'customer', name: 'Beispiel Kunde AG', address: { street: 'Hauptstrasse', houseNo: '7', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: 'cust' }), 'customer').contact.id;
  const receipt = ok(
    call('create_document', {
      type: 'invoice',
      contactId: customer,
      currency: 'CHF',
      dueDate: '2026-08-05',
      lines: [{ description: 'Restauration', unitPriceMinor: 2_000_000, taxCode: 'UST81' }],
      idempotencyKey: 'rec-doc',
    }),
    'receipt doc',
  ).document.id;
  ok(call('issue_invoice', { invoiceId: receipt, idempotencyKey: 'rec-issue' }), 'receipt issue');
  // A book issued before S1a: no frozen account, so the landing account is unknown.
  deps.store.db.exec('DROP TRIGGER IF EXISTS document_snapshot_no_delete');
  deps.store.db.prepare('DELETE FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').run(workspaceId, receipt);
  const vendor = ok(call('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant AG', idempotencyKey: 'v' }), 'vendor').contact.id;
  const bill = ok(
    call('record_expense', {
      vendorId: vendor,
      billDate: '2026-07-14',
      dueDate: '2026-08-13',
      amountMinor: 1_500_000,
      amountIsGross: true,
      currency: 'CHF',
      taxCode: 'VST-M',
      expenseAccountId: accId('6500'),
      vendorReference: 'RE-probe',
      idempotencyKey: 'bill',
    }),
    'bill',
  ).vendorBillId;
  return { deps, workspaceId, call, A, B, receipt, bill };
}

const propose = (p, k, extra = {}) => p.call('liquidity_plan_propose', { floorMinor: 0, bankAccountIds: [p.B], idempotencyKey: k, ...extra });

test('D254 item 8, the critic\'s probe: under exclude (default) the plan refuses again and names the 21\'620; under include it pays', () => {
  const p = probe();
  const f = ok(p.call('liquidity_forecast', { bankAccountIds: [p.B] }), 'forecast');
  const flow = f.flows.find((x) => x.ref === p.receipt);
  assert.ok(flow && flow.amountMinor === 2_162_000 && flow.provenance.includes('account_unknown'), `premise: the receipt is counted and tagged: ${JSON.stringify(flow)}`);

  const refused = propose(p, 'plan-exclude');
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'floor_breached_by_schedule');
  assert.equal(refused.balanceMinor, -500_000, 'as if the receipt were absent: 10\'000 less the 15\'000 bill');
  assert.deepEqual(
    { count: refused.unknownReceipts.count, sumMinor: refused.unknownReceipts.sumMinor, counted: refused.unknownReceipts.counted },
    { count: 1, sumMinor: 2_162_000, counted: false },
    'the refusal names the receipt it did not rely on',
  );
  assert.equal(refused.unknownReceipts.receipts[0].ref, p.receipt);

  set(p, PLAN, 'include');
  const paid = ok(propose(p, 'plan-include'), 'include');
  const line = paid.plan.lines.find((l) => l.vendorBillId === p.bill);
  assert.equal(line.action, 'pay', 'include: the receipt clears the bill (the behaviour before D254)');
  assert.deepEqual(
    { count: paid.plan.unknownReceipts.count, sumMinor: paid.plan.unknownReceipts.sumMinor, counted: paid.plan.unknownReceipts.counted },
    { count: 1, sumMinor: 2_162_000, counted: true },
  );
  // The reads name it too.
  const got = ok(p.call('liquidity_plan_get', { planId: paid.planId }), 'get').plan;
  assert.equal(got.unknownReceipts.sumMinor, 2_162_000);
  assert.equal(got.unknownReceipts.counted, true);
  const listed = ok(p.call('liquidity_plan_list', {}), 'list').plans.find((x) => x.id === paid.planId);
  assert.equal(listed.unknownReceipts.count, 1);
});

test('D254 item 8: under exclude a plan that keeps its floor without the receipt is proposed, names it, and does not count it', () => {
  const p = probe('probe-low');
  const plan = ok(propose(p, 'low', { floorMinor: -600_000 }), 'propose at a floor the bill alone keeps');
  assert.deepEqual([plan.plan.unknownReceipts.count, plan.plan.unknownReceipts.sumMinor, plan.plan.unknownReceipts.counted], [1, 2_162_000, false]);
  assert.equal(plan.plan.minBalanceMinor, -500_000, 'the low is the balance without the receipt');
  assert.equal(ok(p.call('liquidity_plan_get', { planId: plan.planId }), 'get').plan.unknownReceipts.counted, false);
});

test('D254 item 8: a change of the setting makes a plan that depended on it stale', () => {
  const p = probe('probe-stale');
  set(p, PLAN, 'include');
  const plan = ok(propose(p, 'inc'), 'include');
  set(p, PLAN, 'exclude');
  const draft = p.call('liquidity_plan_draft_batches', { planId: plan.planId, bankAccountId: p.B, idempotencyKey: 'draft' });
  assert.equal(draft.ok, false);
  assert.equal(draft.error, 'stale_plan', JSON.stringify(draft));
});

test('D254 item 8: a plan with no receipt of unknown account hashes as before D254, under both values', () => {
  const p = probe('probe-full');
  // The full forecast (every account) places nothing: no receipt is unknown, so neither value changes the plan.
  const a = ok(p.call('liquidity_plan_propose', { floorMinor: 0, idempotencyKey: 'full-ex' }), 'exclude');
  assert.equal(a.plan.unknownReceipts.count, 0);
  set(p, PLAN, 'include');
  const b = ok(p.call('liquidity_plan_propose', { floorMinor: 0, idempotencyKey: 'full-in' }), 'include');
  assert.equal(b.planId, a.planId, 'the same inputs hash: the stored proposal answers');
  assert.equal(b.replayed, true);
  assert.equal(a.plan.inputsHash, b.plan.inputsHash);
});

test('D254 item 8: the plan names the receipts over REST (handleRest) and MCP (callTool) alike', () => {
  const p = probe('probe-faces');
  const rest = handleRest('liquidity_plan_propose', { workspaceId: p.workspaceId, floorMinor: 0, bankAccountIds: [p.B], idempotencyKey: 'rest' }, p.deps).body;
  assert.equal(rest.error, 'floor_breached_by_schedule');
  assert.equal(rest.unknownReceipts.sumMinor, 2_162_000);
  const mcp = JSON.parse(callTool(p.deps, 'liquidity_plan_propose', { workspaceId: p.workspaceId, floorMinor: 0, bankAccountIds: [p.B], idempotencyKey: 'mcp' }).content[0].text);
  assert.equal(mcp.error, 'floor_breached_by_schedule');
  assert.deepEqual(mcp.unknownReceipts, rest.unknownReceipts);
});

test('D254 owner answer B: under exclude a PLANNED inflow naming no account is left out of the plan too, and named', () => {
  const p = probe('probe-planned');
  ok(
    p.call('liquidity_flow_set', { label: 'Darlehen Rückzahlung', direction: 'in', amountMinor: 1_000_000, currency: 'CHF', firstDate: '2026-08-01', recurrence: 'once', idempotencyKey: 'planned-in' }),
    'planned inflow with no account',
  );
  const refused = propose(p, 'planned-exclude');
  assert.equal(refused.error, 'floor_breached_by_schedule', JSON.stringify(refused));
  assert.deepEqual(refused.unknownReceipts.receipts.map((r) => r.kind).sort(), ['planned', 'receivable'], 'the planned inflow is named beside the receipt');
  assert.equal(refused.unknownReceipts.sumMinor, 2_162_000 + 1_000_000);
  assert.equal(refused.unknownReceipts.counted, false);
  assert.equal(refused.balanceMinor, -500_000, 'neither inflow is relied on');
  set(p, PLAN, 'include');
  const paid = ok(propose(p, 'planned-include'), 'include');
  assert.equal(paid.plan.unknownReceipts.counted, true);
  assert.equal(paid.plan.unknownReceipts.count, 2);
});

test('D254 owner (28.11.2026): the forecast\'s as-of day is the book\'s calendar day in its time.zone, not the UTC day', () => {
  const w = world('asof-zone');
  // 23:30 UTC on 02.12 is 00:30 on 03.12 in Zurich.
  w.setNow('2026-12-02T23:30:00.000Z');
  const zurich = forecast(w, [w.accounts.E1]);
  assert.equal(zurich.asOf, '2026-12-03', 'Europe/Zurich (default): the forecast starts on the new local day');
  set(w, 'time.zone', 'UTC');
  const utc = forecast(w, [w.accounts.E1]);
  assert.equal(utc.asOf, '2026-12-02', 'UTC: the book keeps the UTC day');
});
