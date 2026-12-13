/**
 * D252 item 1 (the owner, 26.11.2026): AN APPROVED REMINDER PROPOSAL GOES STALE ON AN ACCOUNT CHANGE.
 *
 * THE DEFECT. An agent's `issue_dunning_run` or `send_dunning_run` Vorschlag was pinned to the run, its items,
 * the debtors, the dunned invoices and the dunning setup, but not to what decides the ACCOUNT the letter asks to
 * be paid into: the party details each item froze (`dunning_item.party_snapshot`, D233), the account each item
 * froze (`dunning_item.reminder_account`, D251, an additive column of tillbooks/site#121), the workspace's bank
 * accounts, the company IBAN and the account keys (`invoices.*`, `dunning.*`). So a person's approval could send
 * a letter whose account a later re-issue or a bank-account change had moved, and an approved issue could freeze
 * an account added or archived after the proposal.
 *
 * THE RULE. Any of those changing after the proposal makes the approval refuse `vorschlag_stale` through the one
 * existing mechanism (`pinFor` in `src/core/agent/vorschlagPin.ts`, re-digested at approval), run nothing and
 * void the row; inputs that did not change keep the proposal valid. The same gap held for `issue_invoice`, which
 * resolves the account the bill names from the same accounts and keys, and is covered alike. `send_invoice`
 * reads no bank account and no account key (an issued invoice mails its frozen snapshot), so a bank-account
 * change never stales it.
 *
 * THE RE-ISSUE RULES (D252 after D251: a re-issued letter is a new letter, resolved for the date printed on it).
 * `dunning.refreeze` (hold or re-issue) and `dunning.letter_date` (the date a re-issued letter prints, the date its
 * account is resolved for) decide the letter a fee reversal re-issues, and the letter a send re-issues itself for a
 * fee a raw Storno reversed before D169. Both are pinned with those acts as the values in force, except the key a
 * per-call override states; every other send, every issue and every invoice reads neither and stays valid.
 *
 * THE LETTER ITSELF. A send also asks again when a re-issue zeroed the fee its letter demanded
 * (`dunning_item.demanded_fee_minor`) or re-dated it (the audit row `letterDateOf` reads), and an issue when the
 * keys its Verzugszins note is restated from (`dunning.interest_from`, `dunning.interest_first_reminder`) changed, or
 * when the start of a note moved because the invoice's first reminder was sent or re-dated. A change that moves no
 * note's start (no note on the level, a dispatch the mode ignores) leaves the proposal valid.
 *
 * Every IBAN here is a SIX sample (CH93 0076 2011 6238 5295 7, CH58 0079 1123 0008 8901 2, QR-IBAN
 * CH44 3199 9123 0008 8901 2); every party is invented. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { reverseOwnedEntry } from '../../dist/core/ledger/reverseEntry.js';
import { fixedClock } from '../../dist/core/clock.js';
import * as pinModule from '../../dist/core/agent/vorschlagPin.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { VORSCHLAG_STALE_MESSAGE } from '../../dist/core/agent/index.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';

/** @typedef {{ ok: boolean, error?: string, [key: string]: any }} Body */
/** @typedef {(fx: any, input: Record<string, any>, accounts: { chf: string, eur: string }) => void} Prepare */
/** @typedef {(fx: any) => Record<string, any>} Scenario */

const PLAIN_IBAN = 'CH93 0076 2011 6238 5295 7';
const OTHER_IBAN = 'CH58 0079 1123 0008 8901 2';
/** Two more plain CH IBANs, check digits computed for this test (synthetic by construction). */
const NEW_PLAIN_IBAN = 'CH66 0076 2011 6238 5295 8';
const THIRD_PLAIN_IBAN = 'CH39 0076 2011 6238 5295 9';

/** The keys D252 names (each in the registry: the pin throws on an unknown key, D252 critic F4). */
const ACCOUNT_KEYS = [
  'invoices.bank_account_by_currency',
  'invoices.currency_account_fallback',
  'invoices.issue_without_payment_part',
  // D270: the issue-day VAT code re-check, pinned with the invoice keys (US-A11.22).
  'invoices.issue_without_tax_code',
  'dunning.frozen_null_account',
  'dunning.legacy_reminder_account',
  'dunning.reminder_account_after_cutover',
];

const studio = (/** @type {any} */ fx) => ({ ...fx.deps, actor: 'studio' });
const agent = (/** @type {any} */ fx) => ({ ...fx.deps, actor: 'agent' });
/** A person's call, in a given workspace (default: the fixture's own). */
const asPerson = (/** @type {any} */ fx, /** @type {string} */ verb, /** @type {Record<string, unknown>} */ input, ws = fx.workspaceId) =>
  /** @type {Body} */ (getAction(verb).run(studio(fx), { workspaceId: ws, ...input }));
const mustOk = (/** @type {Body} */ r, /** @type {string} */ what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
};

/** Two bank accounts of the book (CHF and EUR, both plain IBANs), created by a person before the proposal. */
function seedBankAccounts(/** @type {any} */ fx, ws = fx.workspaceId, prefix = 'ba') {
  const accId = ws === fx.workspaceId ? fx.accId : (/** @type {string} */ n) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, n).id;
  const chf = mustOk(asPerson(fx, 'create_bank_account', { name: 'Geschäftskonto CHF', iban: PLAIN_IBAN, currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: `${prefix}-chf` }, ws), 'CHF account');
  const eur = mustOk(asPerson(fx, 'create_bank_account', { name: 'Geschäftskonto EUR', iban: OTHER_IBAN, currency: 'EUR', ledgerAccountId: accId('1020'), idempotencyKey: `${prefix}-eur` }, ws), 'EUR account');
  return { chf: chf.bankAccount?.id ?? chf.bankAccountId ?? chf.id, eur: eur.bankAccount?.id ?? eur.bankAccountId ?? eur.id };
}

/** A value of `key` other than the one in force, that the setting's own rule accepts. */
function otherValue(/** @type {any} */ fx, /** @type {string} */ key, /** @type {{ chf: string, eur?: string }} */ accounts, ws = fx.workspaceId) {
  const def = settingDef(key);
  const now = /** @type {Body} */ (getAction('settings_get').run(studio(fx), { workspaceId: ws, key })).setting.value;
  if (key === 'invoices.bank_account_by_currency') return now === `CHF=${accounts.chf}` ? `CHF=${accounts.chf},EUR=${accounts.eur}` : `CHF=${accounts.chf}`;
  const values = def.schema.values;
  assert.ok(Array.isArray(values), `${key} is an enum`);
  return values.find((/** @type {string} */ v) => v !== now);
}

/**
 * A world for `verb` (its conformance scenario plus two bank accounts), the agent's proposal over the REST seam,
 * and the input. A send gets a relay that records every letter.
 */
function proposed(/** @type {string} */ verb, /** @type {Prepare | undefined} */ prepare = undefined, /** @type {Scenario} */ scenario = SCENARIOS[verb]) {
  const fx = fixture();
  const accounts = seedBankAccounts(fx);
  const { confirmed: _c, ...rest } = scenario(fx);
  const input = verb.startsWith('send_') ? { ...rest, confirmed: true } : rest;
  prepare?.(fx, input, accounts);
  const box = /** @type {string[]} */ ([]);
  fx.deps.emailRelay = { send: (/** @type {any} */ m) => (box.push(m.to), { ok: true }) };
  const drafted = /** @type {Body} */ (handleRest(verb, input, agent(fx)).body);
  assert.equal(drafted.drafted, true, `${verb} is drafted: ${JSON.stringify(drafted).slice(0, 300)}`);
  return { fx, accounts, input, box, actionId: /** @type {string} */ (drafted.actionId) };
}

const rowOf = (/** @type {any} */ fx, /** @type {string} */ id) => fx.deps.store.db.prepare('SELECT status, pin_digest FROM agent_action WHERE id = ?').get(id);
const approveRest = (/** @type {any} */ fx, /** @type {string} */ id) => handleRest('approve_drafted_action', { workspaceId: fx.workspaceId, actionId: id }, studio(fx));
const approve = (/** @type {any} */ fx, /** @type {string} */ id) => /** @type {Body} */ (approveRest(fx, id).body);

/** What the act would have changed: the run's status, the issued invoice's status, the letters sent. */
function actState(/** @type {any} */ fx, /** @type {Record<string, any>} */ input, /** @type {string[]} */ box) {
  const db = fx.deps.store.db;
  const run = input.runId === undefined ? null : db.prepare('SELECT status, issued_at, sent_at FROM dunning_run WHERE id = ?').get(input.runId);
  const doc = input.invoiceId === undefined ? null : db.prepare('SELECT status, number FROM document WHERE id = ?').get(input.invoiceId);
  const entries = db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(fx.workspaceId).n;
  return JSON.stringify({ run, doc, entries, letters: box.length });
}

/** The company IBAN, which every pinned act prints or resolves from (WORKSPACE_IDENTITY). */
const COMPANY_IBAN_CHANGE = {
  'the company IBAN is changed': (/** @type {any} */ fx) => {
    mustOk(
      asPerson(fx, 'set_creditor_profile', {
        creditorName: 'Conformance GmbH',
        address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
        qrIban: PLAIN_IBAN,
      }),
      'creditor iban',
    );
  },
};

/** A change of one account key to a value other than the one in force. */
const keyChange = (/** @type {string} */ key) => (/** @type {any} */ fx, /** @type {{ chf: string, eur: string }} */ a) => {
  const changed = mustOk(asPerson(fx, 'settings_set', { key, value: otherValue(fx, key, a), reason: 'D252 Test', idempotencyKey: `chg-${key}` }), key);
  assert.equal(changed.changed, true, `${key} changed (the premise)`);
};

/**
 * D252 critic F3: the account keys each act's pin covers, so a change of one stales it and a change of any other does
 * not. No dunning verb reads `invoices.issue_without_payment_part`; a fee reversal reads the payment account keys only
 * where it re-resolves a frozen D251 account (its `d251` world). A reminder send reads no D251 mode (each item holds
 * the one it was issued under), but since D255 round 2 (critic F1) it pins both: a send drafted before its issue
 * digests the account the issue will freeze as computed under them. A send of an issued run over-pins (accepted).
 * D270: `invoices.issue_without_tax_code` is read by the issue; a `legacy_live` send pins the same invoice keys and
 * so over-pins it too (accepted, the same record).
 * @type {Record<string, string[]>}
 */
const KEYS_READ = {
  issue_invoice: ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback', 'invoices.issue_without_payment_part', 'invoices.issue_without_tax_code'],
  send_invoice: ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback', 'invoices.issue_without_payment_part', 'invoices.issue_without_tax_code'],
  issue_dunning_run: ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback', 'dunning.frozen_null_account', 'dunning.legacy_reminder_account', 'dunning.reminder_account_after_cutover'],
  send_dunning_run: ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback', 'dunning.frozen_null_account', 'dunning.legacy_reminder_account', 'dunning.reminder_account_after_cutover'],
  dunning_fee_reverse: ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback'],
};

/** The mapping names the CHF account, set by a person before the proposal: that account decides every CHF bill. */
const /** @type {Prepare} */ mapChf = (fx, _input, a) => {
  mustOk(asPerson(fx, 'settings_set', { key: 'invoices.bank_account_by_currency', value: `CHF=${a.chf}`, reason: 'D255 Test', idempotencyKey: 'map-chf' }), 'the mapping');
};

/** An exchange rate for EUR on the fixture's day, so a EUR invoice can be issued. */
function eurRate(/** @type {any} */ fx, key = 'eur-rate') {
  mustOk(asPerson(fx, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: '2026-07-16', source: 'manual', method: 'daily', idempotencyKey: key }), 'the EUR rate');
}
/** The dunning setup with a booked level-1 fee. */
function feeSetup(/** @type {any} */ fx, key = 'fee-cfg') {
  mustOk(
    asPerson(fx, 'set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3600') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: key,
    }),
    'the fee setup',
  );
}
/** The customer of the CHF world (`SCENARIOS.propose_dunning_run`). */
const customerOf = (/** @type {any} */ fx) => fx.deps.store.db.prepare("SELECT contact_id FROM document WHERE workspace_id = ? AND type = 'invoice' LIMIT 1").get(fx.workspaceId).contact_id;

/**
 * A run over the CHF world's overdue invoice and an overdue EUR invoice of the same customer (issued on a QR-IBAN
 * profile before the v2.4 cutover), so the EUR account can be D250's carrier for the EUR item. Every party and figure
 * is invented.
 */
function eurRun(/** @type {any} */ fx, { fee = false, issue = false } = {}) {
  SCENARIOS.propose_dunning_run(fx);
  eurRate(fx);
  const doc = mustOk(
    asPerson(fx, 'create_document', { type: 'invoice', contactId: customerOf(fx), currency: 'EUR', dueDate: '2026-06-01', lines: [{ description: 'Beratung EU', unitPriceMinor: 80000, taxCode: 'UST81' }], idempotencyKey: 'eur-doc' }),
    'the EUR invoice',
  );
  mustOk(asPerson(fx, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'eur-doc-issue' }), 'the EUR invoice is issued');
  if (fee) feeSetup(fx, 'eur-fee');
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'eur-propose' }), 'the run');
  const currencies = fx.deps.store.db.prepare('SELECT DISTINCT currency FROM dunning_item WHERE run_id = ? ORDER BY currency').all(run.runId).map((/** @type {any} */ r) => r.currency);
  assert.deepEqual(currencies, ['CHF', 'EUR'], 'the run dunns a CHF and a EUR invoice (the premise)');
  if (issue) mustOk(asPerson(fx, 'issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'eur-run-issue' }), 'the run is issued');
  return /** @type {string} */ (run.runId);
}

/** A fee-bearing run issued over an invoice issued before S1a, so each item froze a D251 account a re-issue re-resolves. */
const /** @type {Scenario} */ d251FeeRun = (fx) => {
  SCENARIOS.propose_dunning_run(fx);
  feeSetup(fx, 'd251-fee');
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'd251-propose' }), 'the run');
  const invoiceId = fx.deps.store.db.prepare('SELECT document_id FROM dunning_item WHERE run_id = ? LIMIT 1').get(run.runId).document_id;
  legacyLive(fx, { invoiceId });
  mustOk(asPerson(fx, 'issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'd251-issue' }), 'the run is issued');
  assert.ok(fx.deps.store.db.prepare('SELECT reminder_account FROM dunning_item WHERE run_id = ? LIMIT 1').get(run.runId).reminder_account !== null, 'the item froze a D251 account (the premise)');
  return { workspaceId: fx.workspaceId, runId: run.runId, reason: 'Gebühr erlassen', idempotencyKey: 'd251-rev' };
};

/**
 * The worlds where a bank account decides the payment account, per verb: `mapped` (the mapping names the CHF account),
 * `eur` (a EUR document, whose EUR account is D250's carrier) and, for a fee reversal, `d251` (a run holding a frozen
 * D251 account, the only run whose re-issue reads accounts).
 * @type {Record<string, Record<string, { prepare?: Prepare, scenario?: Scenario }>>}
 */
const WORLDS = {
  issue_invoice: {
    mapped: { prepare: mapChf },
    eur: {
      scenario: (fx) => {
        SCENARIOS.propose_dunning_run(fx);
        eurRate(fx);
        const doc = mustOk(asPerson(fx, 'create_document', { type: 'invoice', contactId: customerOf(fx), currency: 'EUR', lines: [{ description: 'Beratung EU', unitPriceMinor: 80000, taxCode: 'UST81' }], idempotencyKey: 'eur-draft' }), 'the EUR draft');
        return { workspaceId: fx.workspaceId, invoiceId: doc.document.id, idempotencyKey: 'eur-draft-issue' };
      },
    },
  },
  send_invoice: { mapped: { prepare: (fx, input, a) => (legacyLive(fx, input, a), mapChf(fx, input, a)) } },
  issue_dunning_run: {
    mapped: { prepare: mapChf },
    eur: { scenario: (fx) => ({ workspaceId: fx.workspaceId, runId: eurRun(fx), confirmed: true, idempotencyKey: 'eur-run-issue-p' }) },
  },
  send_dunning_run: {
    mapped: { prepare: mapChf },
    eur: { scenario: (fx) => ({ workspaceId: fx.workspaceId, runId: eurRun(fx, { issue: true }), confirmed: true, idempotencyKey: 'eur-run-send' }) },
  },
  dunning_fee_reverse: {
    mapped: { prepare: mapChf, scenario: d251FeeRun },
    eur: { scenario: (fx) => ({ workspaceId: fx.workspaceId, runId: eurRun(fx, { fee: true, issue: true }), reason: 'Gebühr erlassen', idempotencyKey: 'eur-run-rev' }) },
  },
};

/**
 * THE BANK-ACCOUNT CHANGES that move a payment account, each in the world where it does (D252 critic F3 narrowed the pin
 * to those accounts), each run by a person after the agent's proposal.
 * @type {Record<string, { world: string, change: (fx: any, a: { chf: string, eur: string }, input: Record<string, any>) => void }>}
 */
const BANK_CHANGES = {
  'the mapped CHF account is archived': { world: 'mapped', change: (fx, a) => void mustOk(asPerson(fx, 'archive_bank_account', { bankAccountId: a.chf, idempotencyKey: 'chg-archive-chf' }), 'archive') },
  "the mapped CHF account's IBAN is changed": { world: 'mapped', change: (fx, a) => void mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.chf, iban: NEW_PLAIN_IBAN, idempotencyKey: 'chg-iban-chf' }), 'iban') },
  "the mapped CHF account's currency is changed": { world: 'mapped', change: (fx, a) => void mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.chf, currency: 'EUR', idempotencyKey: 'chg-currency-chf' }), 'currency') },
  'a second EUR account is added (D250 then has no single carrier)': {
    world: 'eur',
    change: (fx) => void mustOk(asPerson(fx, 'create_bank_account', { name: 'Zweites EUR-Konto', iban: THIRD_PLAIN_IBAN, currency: 'EUR', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'chg-add-eur' }), 'add'),
  },
  'the EUR account is archived': { world: 'eur', change: (fx, a) => void mustOk(asPerson(fx, 'archive_bank_account', { bankAccountId: a.eur, idempotencyKey: 'chg-archive-eur' }), 'archive') },
  "the EUR account's IBAN is changed": { world: 'eur', change: (fx, a) => void mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.eur, iban: NEW_PLAIN_IBAN, idempotencyKey: 'chg-iban-eur' }), 'iban') },
  "the EUR account's currency is changed": { world: 'eur', change: (fx, a) => void mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.eur, currency: 'CHF', idempotencyKey: 'chg-currency-eur' }), 'currency') },
};

/** The frozen columns of the run's items, which only a send consumes after the issue wrote them. */
const FROZEN_CHANGES = {
  "an item's party snapshot is re-frozen (a D174 re-issue)": (/** @type {any} */ fx, /** @type {any} */ _a, /** @type {any} */ input) => {
    const db = fx.deps.store.db;
    const item = db.prepare('SELECT id, party_snapshot FROM dunning_item WHERE workspace_id = ? AND run_id = ? LIMIT 1').get(fx.workspaceId, input.runId);
    assert.ok(item.party_snapshot !== null, 'the issue froze a party snapshot (the premise)');
    const snap = JSON.parse(item.party_snapshot);
    snap.creditorIban = 'CH5800791123000889012';
    assert.equal(db.prepare('UPDATE dunning_item SET party_snapshot = ? WHERE id = ?').run(JSON.stringify(snap), item.id).changes, 1);
  },
  "an item's frozen reminder account is re-frozen (D251, a D174 re-issue)": (/** @type {any} */ fx, /** @type {any} */ _a, /** @type {any} */ input) => {
    const db = fx.deps.store.db;
    const account = JSON.stringify({ rule: 'legacy', mode: 'freeze', iban: 'CH5800791123000889012', referenceType: 'SCOR', reference: 'RF18539007547034' });
    assert.ok(db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE workspace_id = ? AND run_id = ?').run(account, fx.workspaceId, input.runId).changes >= 1);
  },
};

/** Propose, change, approve: the refusal, nothing ran, the row voided. */
function assertStaleAfter(/** @type {string} */ verb, /** @type {string} */ label, /** @type {Function} */ change, /** @type {Prepare | undefined} */ prepare = undefined, /** @type {Scenario | undefined} */ scenario = undefined) {
  const { fx, accounts, input, box, actionId } = proposed(verb, prepare, scenario);
  try {
    assert.notEqual(rowOf(fx, actionId).pin_digest, null, `${verb} is pinned`);
    change(fx, accounts, input);
    const before = actState(fx, input, box);
    const decided = approve(fx, actionId);
    assert.equal(decided.error, 'vorschlag_stale', `${verb} after ${label}: ${JSON.stringify(decided).slice(0, 300)}`);
    assert.equal(actState(fx, input, box), before, `${verb} after ${label}: nothing ran`);
    assert.deepEqual(box, [], `${verb} after ${label}: no letter left`);
    assert.equal(rowOf(fx, actionId).status, 'stale', `${verb} after ${label}: the row is voided`);
  } finally {
    fx.deps.store.close();
  }
}

// --- each covered input, changed after the proposal ------------------------------------------------------

/** The default world of a verb (its conformance scenario; a `legacy_live` invoice for the send). */
const DEFAULT_PREPARE = /** @type {Record<string, Prepare | undefined>} */ ({ send_invoice: (fx, input) => legacyLive(fx, input) });

for (const verb of Object.keys(KEYS_READ)) {
  for (const [label, change] of Object.entries(COMPANY_IBAN_CHANGE)) {
    test(`D252 ${verb}: ${label} after the proposal, and the approval refuses vorschlag_stale and runs nothing`, () => {
      assertStaleAfter(verb, label, change, DEFAULT_PREPARE[verb]);
    });
  }
  for (const [label, { world, change }] of Object.entries(BANK_CHANGES)) {
    const w = WORLDS[verb][world];
    if (w === undefined) continue;
    test(`D252 ${verb} (${world} world): ${label} after the proposal, and the approval refuses vorschlag_stale and runs nothing`, () => {
      assertStaleAfter(verb, label, change, w.prepare, w.scenario);
    });
  }
  for (const key of ACCOUNT_KEYS) {
    const reads = KEYS_READ[verb].includes(key);
    // A fee reversal reads the keys only where it re-resolves a frozen D251 account.
    const w = verb === 'dunning_fee_reverse' && reads ? WORLDS.dunning_fee_reverse.mapped : { prepare: DEFAULT_PREPARE[verb], scenario: undefined };
    test(`D252 ${verb}: the setting ${key} is changed after the proposal, and the approval ${reads ? 'refuses vorschlag_stale (its pin covers the key)' : 'still runs (D252 critic F3: it reads no such key)'}`, () => {
      (reads ? assertStaleAfter : assertRunsAfter)(verb, `the setting ${key} is changed`, keyChange(key), w.prepare, w.scenario);
    });
  }
}

for (const [label, change] of Object.entries(FROZEN_CHANGES)) {
  test(`D252 send_dunning_run: ${label} after the proposal, and the approval sends nothing`, () => {
    assertStaleAfter('send_dunning_run', label, change);
  });
}

// --- D255 item 1: a send drafted with its issue survives the issue (the columns the issue fills read as intent) -----

/**
 * The agent's natural pair: it drafts `issue_dunning_run` and `send_dunning_run` for one proposed run. The issue fills
 * each item's `party_snapshot`, `demanded_fee_minor` and `reminder_account` from inputs the send pins itself (the
 * company identity, the debtors, the run's fee, the bank accounts and account keys), so the send's digest reads those
 * columns as the intent the draft carried (the D163 model), and approving the issue never stales the send. A real
 * change after the issue (a re-issue, a re-dated letter, another account or other party details) still does.
 * @param {{ fee?: boolean, legacy?: boolean }} opts
 */
function naturalPair(opts = {}) {
  const fx = fixture();
  const accounts = seedBankAccounts(fx);
  SCENARIOS.propose_dunning_run(fx);
  if (opts.fee === true) {
    mustOk(
      asPerson(fx, 'set_dunning_config', {
        levels: [
          { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3600') },
          { level: 2, daysOverdue: 20, feeMinor: 0 },
          { level: 3, daysOverdue: 30, feeMinor: 0 },
        ],
        idempotencyKey: 'np-cfg',
      }),
      'the fee setup',
    );
  }
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'np-propose' }), 'the run');
  const runId = /** @type {string} */ (run.runId);
  if (opts.legacy === true) {
    // The dunned invoice was issued before S1a (no frozen snapshot), so the issue freezes a D251 account on the item.
    const invoiceId = fx.deps.store.db.prepare('SELECT document_id FROM dunning_item WHERE run_id = ? LIMIT 1').get(runId).document_id;
    legacyLive(fx, { invoiceId });
  }
  const box = /** @type {string[]} */ ([]);
  fx.deps.emailRelay = { send: (/** @type {any} */ m) => (box.push(m.to), { ok: true }) };
  const issue = /** @type {Body} */ (handleRest('issue_dunning_run', { workspaceId: fx.workspaceId, runId, idempotencyKey: 'np-issue' }, agent(fx)).body);
  const send = /** @type {Body} */ (handleRest('send_dunning_run', { workspaceId: fx.workspaceId, runId, confirmed: true, idempotencyKey: 'np-send' }, agent(fx)).body);
  assert.equal(issue.drafted && send.drafted, true, 'both are drafted (the premise)');
  return { fx, accounts, runId, box, issueId: /** @type {string} */ (issue.actionId), sendId: /** @type {string} */ (send.actionId) };
}
const itemsOf = (/** @type {any} */ fx, /** @type {string} */ runId) =>
  fx.deps.store.db.prepare('SELECT id, party_snapshot, demanded_fee_minor, fee_minor, reminder_account FROM dunning_item WHERE run_id = ? ORDER BY id').all(runId);

for (const [world, opts] of /** @type {[string, { fee?: boolean, legacy?: boolean }][]} */ ([
  ['no fee', {}],
  ['a booked fee', { fee: true }],
  ['a legacy_live invoice (the issue freezes a D251 account)', { legacy: true }],
])) {
  test(`D255 item 1 (${world}): draft the issue and the send, approve the issue, approve the send: the letter leaves`, () => {
    const { fx, runId, box, issueId, sendId } = naturalPair(opts);
    try {
      mustOk(approve(fx, issueId), 'the issue');
      const items = itemsOf(fx, runId);
      assert.ok(items.every((/** @type {any} */ i) => i.party_snapshot !== null), 'the issue froze the party details (the premise)');
      if (opts.fee === true) assert.ok(items.some((/** @type {any} */ i) => i.demanded_fee_minor > 0), 'the issue froze the demanded fee (the premise)');
      if (opts.legacy === true) assert.ok(items.every((/** @type {any} */ i) => i.reminder_account !== null), 'the issue froze a D251 account (the premise)');
      const decided = approve(fx, sendId);
      assert.equal(decided.ok, true, `the send drafted with its issue: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.equal(rowOf(fx, sendId).status, 'executed');
      assert.ok(box.length > 0, 'the letter left');
    } finally {
      fx.deps.store.close();
    }
  });
}

test('D255 item 1: the run engine provides the issue functions the pin recomputes with (the port), and the pin imports no engine module', async () => {
  const { dunningIssueFills } = await import('../../dist/core/agent/dunningIssueFills.js');
  const fills = dunningIssueFills();
  assert.equal(typeof fills?.partySnapshotNow, 'function', 'partySnapshotNow is provided once the engine loaded');
  assert.equal(typeof fills?.reminderAccountAtIssue, 'function', 'reminderAccountAtIssue is provided once the engine loaded');
  const pin = readFileSync(new URL('../../src/core/agent/vorschlagPin.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(pin, /from '\.\.\/dunning\/(run|pdf|reads)\.js'/, 'a static import of the engine would put it under the pin (a module cycle)');
});

/** Changes after the issue was approved that alter the letter the send would mail: each stales the send. */
const AFTER_ISSUE_CHANGES = {
  'the fee is reversed under dunning.letter_date = today on a later day (the letter is re-issued without the fee and re-dated)': {
    opts: { fee: true },
    change: (/** @type {any} */ fx, /** @type {string} */ runId) => {
      mustOk(asPerson(fx, 'settings_set', { key: 'dunning.letter_date', value: 'today', reason: 'D255 Test', idempotencyKey: 'np-today' }), 'letter_date today');
      fx.deps.clock = fixedClock(LATER);
      const r = mustOk(asPerson(fx, 'dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: 'np-rev' }), 'the reversal');
      assert.ok(r.lettersReissuedItemIds.length > 0, 'the letter was re-issued (the premise)');
    },
  },
  'the fee is reversed under dunning.letter_date = run_date (the letter is re-issued without the fee, its date stands)': {
    opts: { fee: true },
    change: (/** @type {any} */ fx, /** @type {string} */ runId) => {
      const r = mustOk(asPerson(fx, 'dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: 'np-rev-run' }), 'the reversal');
      assert.ok(r.lettersReissuedItemIds.length > 0, 'the letter was re-issued (the premise)');
    },
  },
  "another account is written into an item's frozen reminder account": {
    opts: { legacy: true },
    change: (/** @type {any} */ fx, /** @type {string} */ runId) => {
      const db = fx.deps.store.db;
      const item = db.prepare('SELECT id, reminder_account FROM dunning_item WHERE run_id = ? LIMIT 1').get(runId);
      const held = JSON.parse(item.reminder_account);
      assert.ok(typeof held.iban === 'string', 'the item froze an account (the premise)');
      const other = JSON.stringify({ ...held, iban: 'CH5800791123000889012', referenceType: 'SCOR', reference: 'RF18539007547034' });
      assert.equal(db.prepare('UPDATE dunning_item SET reminder_account = ? WHERE id = ?').run(other, item.id).changes, 1);
    },
  },
  "other party details are written into an item's frozen snapshot (another company IBAN on the letter)": {
    opts: {},
    change: (/** @type {any} */ fx, /** @type {string} */ runId) => {
      const db = fx.deps.store.db;
      const item = db.prepare('SELECT id, party_snapshot FROM dunning_item WHERE run_id = ? LIMIT 1').get(runId);
      const snap = JSON.parse(item.party_snapshot);
      snap.creditorIban = 'CH5800791123000889012';
      assert.equal(db.prepare('UPDATE dunning_item SET party_snapshot = ? WHERE id = ?').run(JSON.stringify(snap), item.id).changes, 1);
    },
  },
  "the frozen demand is rewritten (the letter asks for another fee)": {
    opts: { fee: true },
    change: (/** @type {any} */ fx, /** @type {string} */ runId) => {
      const db = fx.deps.store.db;
      assert.ok(db.prepare('UPDATE dunning_item SET demanded_fee_minor = demanded_fee_minor + 500 WHERE run_id = ? AND demanded_fee_minor > 0').run(runId).changes >= 1);
    },
  },
};
for (const [label, { opts, change }] of Object.entries(AFTER_ISSUE_CHANGES)) {
  test(`D255 item 1: the natural pair, and ${label} after the issue: the send refuses vorschlag_stale and sends nothing`, () => {
    const { fx, runId, box, issueId, sendId } = naturalPair(opts);
    try {
      mustOk(approve(fx, issueId), 'the issue');
      change(fx, runId);
      const decided = approve(fx, sendId);
      assert.equal(decided.error, 'vorschlag_stale', `${label}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.deepEqual(box, [], 'no letter left');
      assert.equal(rowOf(fx, sendId).status, 'stale');
    } finally {
      fx.deps.store.close();
    }
  });
}

// --- inputs that did not change keep the proposal valid -----------------------------------------------------

/** Propose, change something the pin must ignore, approve: the act runs and the row is executed. */
function assertRunsAfter(/** @type {string} */ verb, /** @type {string} */ label, /** @type {Function} */ change, /** @type {Prepare | undefined} */ prepare = undefined, /** @type {Scenario | undefined} */ scenario = undefined) {
  const { fx, accounts, input, box, actionId } = proposed(verb, prepare, scenario);
  try {
    change(fx, accounts, input);
    const decided = approve(fx, actionId);
    assert.equal(decided.ok, true, `${verb} after ${label}: ${JSON.stringify(decided).slice(0, 300)}`);
    assert.equal(rowOf(fx, actionId).status, 'executed', `${verb} after ${label}`);
    if (verb === 'send_dunning_run') assert.ok(box.length > 0, `${verb} after ${label}: the letter left`);
  } finally {
    fx.deps.store.close();
  }
}

/** @type {Record<string, (fx: any, a: { chf: string, eur: string }, input: Record<string, any>) => void>} */
const NOT_CONTENT = {
  'nothing changes': () => {},
  'a bank account is renamed (its name is on no letter and no bill)': (fx, a) => {
    mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.eur, name: 'Euro-Konto', idempotencyKey: 'nc-rename' }), 'rename');
  },
  'an account key is set to the value already in force': (fx) => {
    mustOk(asPerson(fx, 'settings_set', { key: 'invoices.currency_account_fallback', value: 'use', reason: 'D252 Test', idempotencyKey: 'nc-same' }), 'same value');
  },
  // D252 critic F3: an account no resolution of the proposal's documents can reach.
  'a USD bank account is added (no document of the proposal is in USD)': (fx) => {
    mustOk(asPerson(fx, 'create_bank_account', { name: 'Dollar-Konto', iban: THIRD_PLAIN_IBAN, currency: 'USD', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'nc-usd' }), 'USD account');
  },
  'a plain CHF account is added (no mapping names it: a CHF bill is paid into the profile IBAN)': (fx) => {
    mustOk(asPerson(fx, 'create_bank_account', { name: 'Sparkonto CHF', iban: NEW_PLAIN_IBAN, currency: 'CHF', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'nc-chf' }), 'CHF account');
  },
  'the EUR account is archived (no document of the proposal is in EUR)': (fx, a) => {
    mustOk(asPerson(fx, 'archive_bank_account', { bankAccountId: a.eur, idempotencyKey: 'nc-archive-eur' }), 'archive');
  },
  "the CHF account's IBAN is changed (no mapping names it)": (fx, a) => {
    mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: a.chf, iban: NEW_PLAIN_IBAN, idempotencyKey: 'nc-iban-chf' }), 'iban');
  },
  // The critic's workflow list: the ordinary work of a book while a proposal waits.
  'an unrelated contact is created': (fx) => {
    mustOk(asPerson(fx, 'create_contact', { partyRole: 'customer', name: 'Andere Kundschaft AG', email: 'info@andere.example', idempotencyKey: 'nc-contact' }), 'contact');
  },
  'an unrelated invoice is issued and paid': (fx) => {
    const c = mustOk(asPerson(fx, 'create_contact', { partyRole: 'customer', name: 'Dritte Kundschaft GmbH', address: { street: 'Seeweg', houseNo: '3', zip: '6000', city: 'Luzern', country: 'CH' }, email: 'buchhaltung@dritte.example', idempotencyKey: 'nc-c3' }), 'contact');
    const d = mustOk(asPerson(fx, 'create_document', { type: 'invoice', contactId: c.contact.id, currency: 'CHF', lines: [{ description: 'Workshop', unitPriceMinor: 50000, taxCode: 'UST81' }], idempotencyKey: 'nc-d3' }), 'invoice');
    mustOk(asPerson(fx, 'issue_invoice', { invoiceId: d.document.id, idempotencyKey: 'nc-i3' }), 'issue');
    mustOk(
      asPerson(fx, 'record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 54050, bankAccountId: fx.accId('1020'), allocations: [{ documentId: d.document.id, amountMinor: 54050 }], intent: 'post_payment', idempotencyKey: 'nc-p3' }),
      'payment',
    );
  },
  'an exchange rate is recorded': (fx) => {
    eurRate(fx, 'nc-rate');
  },
  'a setting D252 does not name is changed': (fx) => {
    mustOk(asPerson(fx, 'settings_set', { key: 'documents.archive_pdf', value: settingDef('documents.archive_pdf').schema.type === 'boolean' ? !settingDef('documents.archive_pdf').default : 'off', reason: 'D252 Test', idempotencyKey: 'nc-other' }), 'other key');
  },
};

for (const verb of ['issue_dunning_run', 'send_dunning_run', 'issue_invoice']) {
  for (const [label, change] of Object.entries(NOT_CONTENT)) {
    test(`D252 ${verb}: ${label} after the proposal, and the approval still runs (no false staleness)`, () => {
      assertRunsAfter(verb, label, change);
    });
  }
}

test('D252: a reset that leaves the value in force unchanged does not stale a pending reminder (the pin digests the value in force, not the row)', () => {
  const fx = fixture();
  try {
    seedBankAccounts(fx);
    // The person stores the DEFAULT explicitly (off, then use): a row now holds the value the default gives.
    mustOk(asPerson(fx, 'settings_set', { key: 'invoices.currency_account_fallback', value: 'off', reason: 'D252 Test', idempotencyKey: 'rs-off' }), 'off');
    mustOk(asPerson(fx, 'settings_set', { key: 'invoices.currency_account_fallback', value: 'use', reason: 'D252 Test', idempotencyKey: 'rs-use' }), 'use');
    assert.ok(fx.deps.store.db.prepare("SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = 'invoices.currency_account_fallback'").get(fx.workspaceId), 'the explicit row exists (the premise)');
    const { confirmed: _c, ...input } = SCENARIOS.issue_dunning_run(fx);
    const drafted = /** @type {Body} */ (handleRest('issue_dunning_run', input, agent(fx)).body);
    assert.equal(drafted.drafted, true);
    mustOk(asPerson(fx, 'settings_reset', { key: 'invoices.currency_account_fallback', reason: 'D252 Test', idempotencyKey: 'rs-reset' }), 'reset');
    assert.equal(fx.deps.store.db.prepare("SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = 'invoices.currency_account_fallback'").get(fx.workspaceId), undefined, 'the row is gone');
    const decided = approve(fx, drafted.actionId);
    assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
  } finally {
    fx.deps.store.close();
  }
});

// --- send_invoice: a frozen invoice reads no account; a legacy_live one does under the D251 build -------------

/**
 * Turn the scenario's issued invoice into a `legacy_live` one (issued before S1a, no `document_snapshot`), the way a
 * book from before the freeze holds it: the immutability guard is lifted for the one DELETE and put back.
 * @type {Prepare}
 */
const legacyLive = (fx, input) => {
  const db = fx.deps.store.db;
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'document_snapshot_no_delete'").get();
  db.exec('DROP TRIGGER document_snapshot_no_delete');
  try {
    assert.equal(db.prepare('DELETE FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').run(fx.workspaceId, input.invoiceId).changes, 1, 'the invoice had a snapshot (the premise)');
  } finally {
    db.exec(guard.sql);
  }
};
for (const [label, change] of Object.entries(NOT_CONTENT)) {
  test(`D252 send_invoice (legacy_live): ${label} after the proposal, and the approval still sends`, () => {
    assertRunsAfter('send_invoice', label, change, legacyLive);
  });
}
for (const [label, { change }] of Object.entries(BANK_CHANGES).filter(([, c]) => c.world === 'mapped')) {
  test(`D252 send_invoice (frozen): ${label} does not stale a send, which mails the frozen snapshot and reads no account`, () => {
    assertRunsAfter('send_invoice', label, change, mapChf);
  });
}

// --- dunning_fee_reverse: a re-issue of an unsent letter re-takes its party details and account ---------------

for (const [label, change] of Object.entries(FROZEN_CHANGES)) {
  test(`D252 dunning_fee_reverse: ${label} after the proposal, and the approval reverses nothing`, () => {
    assertStaleAfter('dunning_fee_reverse', label, change);
  });
}
for (const [label, { world, change }] of Object.entries(BANK_CHANGES)) {
  test(`D252 critic F3 dunning_fee_reverse (no frozen D251 account, ${world} change): ${label} after the proposal, and the approval still reverses (the re-issue reads no account)`, () => {
    assertRunsAfter('dunning_fee_reverse', label, change, world === 'mapped' ? mapChf : undefined);
  });
}
for (const [label, change] of Object.entries(NOT_CONTENT)) {
  test(`D252 dunning_fee_reverse: ${label} after the proposal, and the approval still reverses`, () => {
    assertRunsAfter('dunning_fee_reverse', label, change);
  });
}

// --- the re-issue rules: whether an unsent letter is re-issued, and the date it prints (D252 after D251) --------

/**
 * D251's owner answers: a re-issued letter is a new letter, resolved for the date printed on it. So the two D174 keys
 * that decide whether a fee reversal re-issues the unsent letters (`dunning.refreeze`) and the date they then print
 * (`dunning.letter_date`, the date the account is resolved for) are pinned with the acts that re-issue: every
 * `dunning_fee_reverse`, and a `send_dunning_run` of a run whose fee a raw Storno reversed before D169.
 */
const REISSUE_KEYS = ['dunning.refreeze', 'dunning.letter_date'];

/** @type {Record<string, (fx: any, a: { chf: string, eur: string }, input: Record<string, any>) => void>} */
const REISSUE_CHANGES = {};
for (const key of REISSUE_KEYS) {
  REISSUE_CHANGES[`the setting ${key} is changed`] = (fx, a) => {
    const changed = mustOk(asPerson(fx, 'settings_set', { key, value: otherValue(fx, key, a), reason: 'D252 Test', idempotencyKey: `chg-${key}` }), key);
    assert.equal(changed.changed, true, `${key} changed (the premise)`);
  };
}
/** The same keys set to the value already in force: the pin digests the value in force, so nothing moves. */
const REISSUE_SAME = {
  'the re-issue keys are set to the values already in force': (/** @type {any} */ fx) => {
    for (const key of REISSUE_KEYS) {
      mustOk(asPerson(fx, 'settings_set', { key, value: settingDef(key).default, reason: 'D252 Test', idempotencyKey: `same-${key}` }), key);
    }
  },
};

/** The raw Storno a book written before D169 could carry (no `fee_reverse` audit row), as test/dunning simulates it. */
function legacyRawReverse(/** @type {any} */ fx, /** @type {string} */ entryId, /** @type {string} */ key) {
  const ctx = makeContext(fx.deps.store, {
    workspaceId: fx.workspaceId,
    actor: 'user_1',
    clock: fx.deps.clock,
    ids: fx.deps.ids,
    ...ledgerPorts({ store: fx.deps.store, workspaceId: fx.workspaceId, ids: fx.deps.ids }),
  });
  const r = reverseOwnedEntry(ctx, { entryId, idempotencyKey: key }, 'dunning_fee_reverse');
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.reversalId;
}
const feeEntryOf = (/** @type {any} */ fx, /** @type {string} */ runId) => fx.deps.store.db.prepare('SELECT fee_entry_id FROM dunning_run WHERE id = ?').get(runId).fee_entry_id;

/** A send of a fee-bearing issued run (the fee-reverse world), the fee standing. */
const /** @type {Scenario} */ feeRunSend = (fx) => {
  const { runId } = SCENARIOS.dunning_fee_reverse(fx);
  assert.ok(feeEntryOf(fx, runId) !== null, 'the run booked a fee (the premise)');
  return { workspaceId: fx.workspaceId, runId, confirmed: true, idempotencyKey: 'd252-reissue-send' };
};
/** The same send after a raw Storno reversed the fee before D169: the send re-issues the unsent letter itself. */
const /** @type {Scenario} */ legacyStornoSend = (fx) => {
  const input = feeRunSend(fx);
  legacyRawReverse(fx, feeEntryOf(fx, input.runId), 'd252-legacy-storno');
  return input;
};
/** The same send after the verb reversed the fee (it re-issued the letter in its own transaction). */
const /** @type {Scenario} */ verbReversedSend = (fx) => {
  const input = feeRunSend(fx);
  mustOk(asPerson(fx, 'dunning_fee_reverse', { runId: input.runId, reason: 'Gebühr erlassen', idempotencyKey: 'd252-verb-reverse' }), 'the reversal');
  return input;
};
/** An even legacy chain (reversed, then reversed back): the fee stands again and the send re-issues nothing. */
const /** @type {Scenario} */ evenChainSend = (fx) => {
  const input = feeRunSend(fx);
  const r1 = legacyRawReverse(fx, feeEntryOf(fx, input.runId), 'd252-even-1');
  legacyRawReverse(fx, r1, 'd252-even-2');
  return input;
};
/** A fee reversal with a per-call override of one key (D174): the overridden key is stated, so not read. */
const overriding = (/** @type {string} */ field, /** @type {string} */ value) => /** @type {Scenario} */ ((fx) => ({ ...SCENARIOS.dunning_fee_reverse(fx), [field]: value, overrideReason: 'D252 Test' }));

for (const [label, change] of Object.entries(REISSUE_CHANGES)) {
  test(`D252 dunning_fee_reverse: ${label} after the proposal, and the approval reverses nothing (it decides the re-issued letter)`, () => {
    assertStaleAfter('dunning_fee_reverse', label, change);
  });
  test(`D252 send_dunning_run (a legacy raw Storno, the send re-issues): ${label} after the proposal, and the approval sends nothing`, () => {
    assertStaleAfter('send_dunning_run', label, change, undefined, legacyStornoSend);
  });
  for (const [world, scenario] of /** @type {[string, Scenario | undefined][]} */ ([
    ['no fee', undefined],
    ['the fee standing', feeRunSend],
    ['the fee reversed by dunning_fee_reverse', verbReversedSend],
    ['an even legacy chain', evenChainSend],
  ])) {
    test(`D252 send_dunning_run (${world}, the send re-issues nothing): ${label} after the proposal, and the approval still sends`, () => {
      assertRunsAfter('send_dunning_run', label, change, undefined, scenario);
    });
  }
  for (const verb of ['issue_dunning_run', 'issue_invoice']) {
    test(`D252 ${verb}: ${label} after the proposal, and the approval still runs (it reads neither re-issue key)`, () => {
      assertRunsAfter(verb, label, change);
    });
  }
}
for (const [label, change] of Object.entries(REISSUE_SAME)) {
  test(`D252 dunning_fee_reverse: ${label} after the proposal, and the approval still reverses`, () => {
    assertRunsAfter('dunning_fee_reverse', label, change);
  });
  test(`D252 send_dunning_run (a legacy raw Storno): ${label} after the proposal, and the approval still sends`, () => {
    assertRunsAfter('send_dunning_run', label, change, undefined, legacyStornoSend);
  });
}
test('D252 send_dunning_run (a legacy raw Storno): nothing changed, and the approved send re-issues the letter without the fee', () => {
  const { fx, input, box, actionId } = proposed('send_dunning_run', undefined, legacyStornoSend);
  try {
    mustOk(approve(fx, actionId), 'the send');
    assert.ok(box.length > 0, 'the letter left');
    const fees = fx.deps.store.db.prepare('SELECT demanded_fee_minor AS f FROM dunning_item WHERE run_id = ?').all(input.runId);
    assert.ok(fees.every((/** @type {any} */ r) => r.f === 0), 'the send re-issued the letter without the fee (the premise of the pin)');
  } finally {
    fx.deps.store.close();
  }
});

test('D252 dunning_fee_reverse: a per-call override states its key, so only the other key is pinned', () => {
  // refreeze stated: a change of dunning.refreeze is not read, a change of dunning.letter_date still stales.
  assertRunsAfter('dunning_fee_reverse', 'the setting dunning.refreeze is changed', REISSUE_CHANGES['the setting dunning.refreeze is changed'], undefined, overriding('refreeze', 're-issue'));
  assertStaleAfter('dunning_fee_reverse', 'the setting dunning.letter_date is changed', REISSUE_CHANGES['the setting dunning.letter_date is changed'], undefined, overriding('refreeze', 're-issue'));
  // letterDate stated: the reverse.
  assertRunsAfter('dunning_fee_reverse', 'the setting dunning.letter_date is changed', REISSUE_CHANGES['the setting dunning.letter_date is changed'], undefined, overriding('letterDate', 'run_date'));
  assertStaleAfter('dunning_fee_reverse', 'the setting dunning.refreeze is changed', REISSUE_CHANGES['the setting dunning.refreeze is changed'], undefined, overriding('letterDate', 'run_date'));
});

// --- the letter a re-issue rewrites: its fee and its date (D252 after D251) ------------------------------------

/** A context for the fixture's book at `at`, with a real audit port, so a re-dating row lands in the hash chain. */
function ctxAt(/** @type {any} */ fx, /** @type {string} */ at) {
  return makeContext(fx.deps.store, {
    workspaceId: fx.workspaceId,
    actor: 'user_1',
    clock: fixedClock(at),
    ids: fx.deps.ids,
    ...ledgerPorts({ store: fx.deps.store, workspaceId: fx.workspaceId, ids: fx.deps.ids }),
  });
}
const runDateOf = (/** @type {any} */ fx, /** @type {string} */ runId) => fx.deps.store.db.prepare('SELECT run_date FROM dunning_run WHERE id = ?').get(runId).run_date;
/** A day after the fixture's run date, so a re-issue under `dunning.letter_date = today` prints another date. */
const LATER = '2026-07-20T09:00:00.000Z';
const redatedRows = (/** @type {any} */ fx) => fx.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'refreeze_without_fee_redated'").get(fx.workspaceId).n;

/** @type {Record<string, (fx: any, a: { chf: string, eur: string }, input: Record<string, any>) => void>} */
const LETTER_CHANGES = {
  'a person reverses the fee under dunning.letter_date = today, a later day (the letter loses its fee and is re-dated)': (fx, _a, input) => {
    mustOk(asPerson(fx, 'settings_set', { key: 'dunning.letter_date', value: 'today', reason: 'D252 Test', idempotencyKey: 'lc-today' }), 'letter_date today');
    fx.deps.clock = fixedClock(LATER);
    const r = mustOk(asPerson(fx, 'dunning_fee_reverse', { runId: input.runId, reason: 'Gebühr erlassen', idempotencyKey: 'lc-rev-today' }), 'the reversal');
    assert.ok(r.lettersReissuedItemIds.length > 0 && redatedRows(fx) > 0, 'the reversal re-issued and re-dated the unsent letter (the premise)');
  },
  'a person reverses the fee under dunning.letter_date = run_date (the letter loses its fee, its date stands)': (fx, _a, input) => {
    const r = mustOk(asPerson(fx, 'dunning_fee_reverse', { runId: input.runId, reason: 'Gebühr erlassen', idempotencyKey: 'lc-rev-run' }), 'the reversal');
    assert.ok(r.lettersReissuedItemIds.length > 0 && redatedRows(fx) === 0, 'the reversal re-issued the unsent letter on its run date (the premise)');
  },
  "a re-issue's re-dating alone (its audit row, dated a later day; the fee untouched)": (fx, _a, input) => {
    const item = fx.deps.store.db.prepare('SELECT id, demanded_fee_minor FROM dunning_item WHERE run_id = ? LIMIT 1').get(input.runId);
    ctxAt(fx, LATER).audit.record({ entityKind: 'dunning_item', entityId: item.id, action: 'refreeze_without_fee_redated', actor: 'user_1', at: LATER });
    assert.equal(redatedRows(fx), 1, 'the re-dating row landed (the premise)');
    assert.equal(fx.deps.store.db.prepare('SELECT demanded_fee_minor FROM dunning_item WHERE id = ?').get(item.id).demanded_fee_minor, item.demanded_fee_minor, 'the fee is untouched (the premise)');
  },
};

for (const [label, change] of Object.entries(LETTER_CHANGES)) {
  test(`D252 send_dunning_run (the fee standing): ${label} after the proposal, and the approval sends nothing`, () => {
    assertStaleAfter('send_dunning_run', label, change, undefined, feeRunSend);
  });
}
test('D252 send_dunning_run: propose a send, run dunning_fee_reverse under letter_date = today, and approving the send refuses vorschlag_stale', () => {
  const { fx, input, box, actionId } = proposed('send_dunning_run', undefined, feeRunSend);
  try {
    mustOk(asPerson(fx, 'settings_set', { key: 'dunning.letter_date', value: 'today', reason: 'D252 Test', idempotencyKey: 'ex-today' }), 'letter_date today');
    fx.deps.clock = fixedClock(LATER);
    const fees = () => fx.deps.store.db.prepare('SELECT demanded_fee_minor AS f FROM dunning_item WHERE run_id = ?').all(input.runId).map((/** @type {any} */ r) => r.f);
    assert.ok(fees().some((f) => f > 0), 'the letter demands the fee (the premise)');
    mustOk(asPerson(fx, 'dunning_fee_reverse', { runId: input.runId, reason: 'Gebühr erlassen', idempotencyKey: 'ex-rev' }), 'the reversal');
    assert.ok(fees().every((f) => f === 0), 'the letter lost its fee (the premise)');
    assert.ok(redatedRows(fx) > 0 && runDateOf(fx, input.runId) !== LATER.slice(0, 10), 'the letter was re-dated to another day (the premise)');
    const decided = approve(fx, actionId);
    assert.equal(decided.error, 'vorschlag_stale', JSON.stringify(decided).slice(0, 300));
    assert.deepEqual(box, [], 'no letter left');
    assert.equal(rowOf(fx, actionId).status, 'stale');
  } finally {
    fx.deps.store.close();
  }
});
test("D252 send_dunning_run (the fee standing): a re-dating row on the run's own date (the letter still prints the run date) leaves the send valid", () => {
  assertRunsAfter(
    'send_dunning_run',
    "a re-dating row on the run's own date",
    (/** @type {any} */ fx, /** @type {any} */ _a, /** @type {any} */ input) => {
      const item = fx.deps.store.db.prepare('SELECT id FROM dunning_item WHERE run_id = ? LIMIT 1').get(input.runId);
      const on = `${runDateOf(fx, input.runId)}T08:00:00.000Z`;
      ctxAt(fx, on).audit.record({ entityKind: 'dunning_item', entityId: item.id, action: 'refreeze_without_fee_redated', actor: 'user_1', at: on });
    },
    undefined,
    feeRunSend,
  );
});

// --- the interest note an issue restates (D252 after D251) --------------------------------------------------------

/**
 * `issue_dunning_run` restates each item's Verzugszins note at issue (D233, US-A15.9) from `dunning.interest_from`
 * (where the note starts) and `dunning.interest_first_reminder` (which first reminder it counts from), the values in
 * force, and freezes it. So both are pinned with the issue; a fee reversal reads the frozen note. D255 round 2 (critic
 * F1): and with every send, which digests the note the issue will freeze as computed from them (a send of an issued
 * run over-pins, accepted: it only asks again).
 */
const INTEREST_KEYS = ['dunning.interest_from', 'dunning.interest_first_reminder'];
/** @type {Record<string, (fx: any, a: { chf: string, eur: string }, input: Record<string, any>) => void>} */
const INTEREST_CHANGES = {};
for (const key of INTEREST_KEYS) {
  INTEREST_CHANGES[`the setting ${key} is changed`] = (fx, a) => {
    const changed = mustOk(asPerson(fx, 'settings_set', { key, value: otherValue(fx, key, a), reason: 'D252 Test', idempotencyKey: `chg-${key}` }), key);
    assert.equal(changed.changed, true, `${key} changed (the premise)`);
  };
}
for (const [label, change] of Object.entries(INTEREST_CHANGES)) {
  test(`D252 issue_dunning_run: ${label} after the proposal, and the approval issues nothing (it restates the interest note)`, () => {
    assertStaleAfter('issue_dunning_run', label, change);
  });
  for (const scenario of [undefined, legacyStornoSend]) {
    test(`D255 round 2 send_dunning_run${scenario === legacyStornoSend ? ' (a legacy raw Storno)' : ''}: ${label} after the proposal, and the approval refuses vorschlag_stale (every send pins the interest keys)`, () => {
      assertStaleAfter('send_dunning_run', label, change, undefined, scenario);
    });
  }
  for (const [verb, scenario] of /** @type {[string, Scenario | undefined][]} */ ([
    ['dunning_fee_reverse', undefined],
    ['issue_invoice', undefined],
  ])) {
    test(`D252 ${verb}${scenario === legacyStornoSend ? ' (a legacy raw Storno)' : ''}: ${label} after the proposal, and the approval still runs (it reads the frozen note, or none)`, () => {
      assertRunsAfter(verb, label, change, undefined, scenario);
    });
  }
}
test('D252 issue_dunning_run: the interest keys set to the values already in force leave the issue valid', () => {
  assertRunsAfter('issue_dunning_run', 'the interest keys are set to the values in force', (/** @type {any} */ fx) => {
    for (const key of INTEREST_KEYS) {
      mustOk(asPerson(fx, 'settings_set', { key, value: settingDef(key).default, reason: 'D252 Test', idempotencyKey: `same-${key}` }), key);
    }
  });
});

// --- the interest start an issue restates: the earlier first reminders it counts from (D252 after D251) ---------

/**
 * Where an issue's Verzugszins note starts depends on the invoice's FIRST reminder (D233, `interestAnchor` in
 * `src/core/dunning/run.ts`): its letter date (the run date, or the day a re-issue re-dated it), its dispatch
 * (`sent_at`) and its frozen deadline, under the two interest keys. The pin digests the start each item's note gets,
 * computed exactly as the issue computes it, so a change that moves no start stales nothing.
 *
 * The world: an invoice due 01.06.2026, a first reminder issued on 16.07.2026 (not sent), and, on 20.08.2026, a
 * proposed second-level run whose level shows interest (5 %). Every party and figure is invented.
 */
const SECOND_RUN_AT = '2026-08-20T09:00:00.000Z';

/**
 * @param {{ interestFrom?: string, which?: string, showInterest?: boolean, fee?: boolean }} opts
 * @returns {Scenario}
 */
const interestWorld = (opts = {}) => (fx) => {
  SCENARIOS.propose_dunning_run(fx);
  if (opts.interestFrom !== undefined) mustOk(asPerson(fx, 'settings_set', { key: 'dunning.interest_from', value: opts.interestFrom, reason: 'D252 Test', idempotencyKey: 'iw-from' }), 'interest_from');
  if (opts.which !== undefined) mustOk(asPerson(fx, 'settings_set', { key: 'dunning.interest_first_reminder', value: opts.which, reason: 'D252 Test', idempotencyKey: 'iw-which' }), 'interest_first_reminder');
  mustOk(
    asPerson(fx, 'set_dunning_config', {
      levels: [
        opts.fee === true ? { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3600') } : { level: 1, daysOverdue: 10, feeMinor: 0 },
        { level: 2, daysOverdue: 20, feeMinor: 0, showInterest: opts.showInterest !== false, interestBp: 500 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'iw-cfg',
    }),
    'the dunning setup',
  );
  const first = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'iw-p1' }), 'the first run');
  mustOk(asPerson(fx, 'issue_dunning_run', { runId: first.runId, confirmed: true, idempotencyKey: 'iw-i1' }), 'the first reminder');
  fx.firstRunId = first.runId;
  fx.deps.clock = fixedClock(SECOND_RUN_AT);
  const second = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'iw-p2' }), 'the second run');
  assert.ok(typeof second.runId === 'string', `a second run was proposed: ${JSON.stringify(second).slice(0, 200)}`);
  const levels = fx.deps.store.db.prepare('SELECT DISTINCT level FROM dunning_item WHERE run_id = ?').all(second.runId).map((/** @type {any} */ r) => r.level);
  assert.deepEqual(levels, [2], 'the second run is a level-2 reminder (the premise)');
  return { workspaceId: fx.workspaceId, runId: second.runId, confirmed: true, idempotencyKey: 'iw-issue' };
};

/** A person sends the first reminder at `at` (its own relay, so the act's letter box stays the second run's). */
const sendFirstAt = (/** @type {string} */ at) => (/** @type {any} */ fx) => {
  const relay = fx.deps.emailRelay;
  const clock = fx.deps.clock;
  fx.deps.emailRelay = { send: () => ({ ok: true }) };
  fx.deps.clock = fixedClock(at);
  try {
    const sent = mustOk(asPerson(fx, 'send_dunning_run', { runId: fx.firstRunId, confirmed: true, idempotencyKey: `iw-send-${at}` }), 'the first reminder is sent');
    assert.ok(fx.deps.store.db.prepare('SELECT sent_at FROM dunning_item WHERE run_id = ? LIMIT 1').get(fx.firstRunId).sent_at !== null, `the first reminder went out (the premise): ${JSON.stringify(sent).slice(0, 200)}`);
  } finally {
    fx.deps.emailRelay = relay;
    fx.deps.clock = clock;
  }
};
/** A person reverses the first reminder's fee under `dunning.letter_date = today`: its unsent letter is re-dated. */
const redateFirst = (/** @type {any} */ fx) => {
  mustOk(asPerson(fx, 'settings_set', { key: 'dunning.letter_date', value: 'today', reason: 'D252 Test', idempotencyKey: 'iw-today' }), 'letter_date today');
  const r = mustOk(asPerson(fx, 'dunning_fee_reverse', { runId: fx.firstRunId, reason: 'Gebühr erlassen', idempotencyKey: 'iw-rev' }), 'the reversal');
  assert.ok(r.lettersReissuedItemIds.length > 0 && redatedRows(fx) > 0, 'the first reminder was re-issued and re-dated (the premise)');
};

/** The note start an issued second-level item froze, per invoice. */
const frozenStarts = (/** @type {any} */ fx, /** @type {string} */ runId) =>
  fx.deps.store.db.prepare('SELECT document_id AS documentId, interest_from AS interestFrom FROM dunning_item WHERE run_id = ? AND interest_from IS NOT NULL ORDER BY document_id').all(runId);

test('D252 issue_dunning_run (interest_from = first_reminder): the first reminder is sent between the proposal and the approval, so the note no longer starts on its letter date, and the approval issues nothing', () => {
  assertStaleAfter('issue_dunning_run', 'the first reminder is sent', sendFirstAt(SECOND_RUN_AT), undefined, interestWorld({ interestFrom: 'first_reminder' }));
});
test('D252 issue_dunning_run (interest_first_reminder = sent): a send of the first reminder recorded before the run date makes the note start, and the approval issues nothing', () => {
  // A send stamps today, which is never before a run proposed today; a book whose dispatch carries an earlier stamp
  // (a clock from another device) is the one way it moves the start under `sent`. The pin reads it as the issue does.
  assertStaleAfter('issue_dunning_run', 'the first reminder is sent, stamped 18.07.2026', sendFirstAt('2026-07-18T09:00:00.000Z'), undefined, interestWorld({ which: 'sent' }));
});
test("D252 issue_dunning_run: the first reminder's letter is re-dated (a fee reversal under letter_date = today) after the proposal, so the note's start moves, and the approval issues nothing", () => {
  assertStaleAfter('issue_dunning_run', 'the first reminder is re-dated', redateFirst, undefined, interestWorld({ fee: true }));
});

test('D252 issue_dunning_run (the defaults): the first reminder is sent after the proposal, which moves no start (the note counts from its letter date), and the approval still issues', () => {
  assertRunsAfter('issue_dunning_run', 'the first reminder is sent', sendFirstAt(SECOND_RUN_AT), undefined, interestWorld());
});
test('D252 issue_dunning_run (interest_first_reminder = sent): the first reminder is sent after the proposal, on the run date, which cannot start the note before the letter, and the approval still issues', () => {
  assertRunsAfter('issue_dunning_run', 'the first reminder is sent', sendFirstAt(SECOND_RUN_AT), undefined, interestWorld({ which: 'sent' }));
});
test('D252 issue_dunning_run (no interest note on the level): the first reminder is sent or re-dated after the proposal, and the approval still issues', () => {
  assertRunsAfter('issue_dunning_run', 'the first reminder is sent', sendFirstAt(SECOND_RUN_AT), undefined, interestWorld({ interestFrom: 'first_reminder', showInterest: false }));
  assertRunsAfter('issue_dunning_run', 'the first reminder is re-dated', redateFirst, undefined, interestWorld({ fee: true, showInterest: false }));
});
/** A person reverses the first reminder's fee at `at` under `dunning.letter_date = today`: its letter is re-dated to that day. */
const redateFirstAt = (/** @type {string} */ at) => (/** @type {any} */ fx) => {
  const clock = fx.deps.clock;
  fx.deps.clock = fixedClock(at);
  try {
    redateFirst(fx);
  } finally {
    fx.deps.clock = clock;
  }
};

/**
 * D252 critic F5: the pin computes each start through the issue's own functions (`../dunning/interest.ts`), so the starts
 * it digests are the ones the issue freezes, under every `dunning.interest_from` value the registry offers, both
 * `dunning.interest_first_reminder` values, and a first reminder as issued, sent (on its own day, after its letter
 * date) and re-dated (a fee reversal under `dunning.letter_date = today` on a later day).
 */
test('D252 issue_dunning_run: nothing changes after the proposal, and the note the issue freezes starts where the pin computed it, for every interest mode and first-reminder state', () => {
  const froms = settingDef('dunning.interest_from').schema.values;
  const whichs = settingDef('dunning.interest_first_reminder').schema.values;
  assert.ok(froms.length >= 3 && whichs.length >= 2, 'the registry offers the modes (the premise)');
  const SENT_ON = '2026-07-18T09:00:00.000Z';
  const REDATED_ON = '2026-07-25T09:00:00.000Z';
  /** @type {Record<string, ((fx: any) => void) | null>} */
  const STATES = { 'as issued': null, sent: sendFirstAt(SENT_ON), 're-dated': redateFirstAt(REDATED_ON) };
  const seen = /** @type {Record<string, string[]>} */ ({});
  for (const interestFrom of froms) {
    for (const which of whichs) {
      for (const [state, change] of Object.entries(STATES)) {
        const label = `${interestFrom} / ${which} / first reminder ${state}`;
        /** @type {Scenario} */
        const scenario = (fx) => {
          const input = interestWorld({ interestFrom, which, fee: state === 're-dated' })(fx);
          change?.(fx);
          return input;
        };
        const { fx, input, actionId } = proposed('issue_dunning_run', undefined, scenario);
        try {
          const pinned = pinModule.interestStartsOf(ctxAt(fx, SECOND_RUN_AT), input.runId);
          mustOk(approve(fx, actionId), `the issue under ${label}`);
          assert.deepEqual(pinned, frozenStarts(fx, input.runId), `the pinned starts are the frozen ones under ${label}`);
          seen[label] = pinned.map((/** @type {any} */ p) => p.interestFrom);
        } finally {
          fx.deps.store.close();
        }
      }
    }
  }
  // The premises: the states move the start the way each mode says, so the equality above is not vacuous.
  assert.deepEqual(seen['due_date / issued / first reminder as issued'], ['2026-06-02'], 'due_date: the day after the due date');
  assert.deepEqual(seen['first_reminder / issued / first reminder sent'], ['2026-07-19'], 'first_reminder: the day after the dispatch');
  assert.deepEqual(seen['first_reminder / sent / first reminder as issued'], [], 'interest_first_reminder = sent: an unsent first reminder starts nothing');
  assert.deepEqual(seen['first_reminder / issued / first reminder re-dated'], ['2026-07-26'], 'first_reminder: the day after the re-dated letter');
  const deadline = seen['first_reminder_deadline / issued / first reminder as issued'];
  assert.equal(deadline.length, 1, 'first_reminder_deadline: a note starts');
  assert.notDeepEqual(seen['first_reminder_deadline / issued / first reminder re-dated'], deadline, 'a re-dated first reminder moves the deadline start');
});

test('D252 critic F5: the pin holds no copy of the interest start, the letter date or the fee chain; it reads the leaves the engine reads', () => {
  const pin = readFileSync(new URL('../../src/core/agent/vorschlagPin.ts', import.meta.url), 'utf8');
  assert.match(pin, /from '\.\.\/dunning\/interest\.js'/, 'the pin imports the interest leaf');
  assert.match(pin, /from '\.\.\/dunning\/feeChain\.js'/, 'the pin imports the fee-chain leaf');
  for (const [copy, pattern] of /** @type {[string, RegExp][]} */ ([
    ['the first-reminder query (firstReminders)', /i\.level = 1/],
    ['the re-dating query (letterDateOf)', /refreeze_without_fee_redated/],
    ['the fee-chain walk (feePostingChain)', /reverses_entry_id/],
    ['the fee_reverse audit probe (reversedByVerb)', /action = 'fee_reverse'/],
    ['a date helper (addDaysIso, daysBetween)', /86400000/],
  ])) {
    assert.doesNotMatch(pin, pattern, `the pin holds no copy of ${copy}`);
  }
  for (const [file, fns] of /** @type {[string, string[]][]} */ ([
    ['../../src/core/dunning/run.ts', ['firstReminders', 'interestAnchor', 'interestFor', 'interestInputs', 'noteFor', 'daysBetween', 'reversedByVerb', 'roundHalfAwayFromZero']],
    ['../../src/core/dunning/reads.ts', ['letterDateOf', 'addDaysIso', 'feePostingChain', 'feeReversalOf']],
  ])) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const fn of fns) assert.doesNotMatch(src, new RegExp(`function ${fn}\\(`), `${file} defines no ${fn} of its own (it imports the leaf)`);
  }
});

test("D252 §H-TENANT: another workspace's first reminder of the same invoice id, sent or re-dated, never moves this issue's interest start", () => {
  const { fx, input, actionId } = proposed('issue_dunning_run', undefined, interestWorld({ interestFrom: 'first_reminder' }));
  try {
    const pinned = rowOf(fx, actionId).pin_digest;
    const docId = fx.deps.store.db.prepare('SELECT document_id FROM dunning_item WHERE run_id = ? LIMIT 1').get(input.runId).document_id;
    const other = mintWorkspace(fx.deps, 'Andere Buchhaltung AG', 'ws-other').workspaceId;
    const otherFx = { deps: fx.deps, workspaceId: other, accId: (/** @type {string} */ n) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, n).id, call: (/** @type {string} */ name, /** @type {any} */ i) => getAction(name).run(fx.deps, { workspaceId: other, ...i }) };
    const relay = fx.deps.emailRelay;
    const { runId: theirRun } = SCENARIOS.send_dunning_run(otherFx);
    fx.deps.emailRelay = relay;
    // Their first reminder, made to name OUR invoice id, sent on an earlier day and re-dated: an unscoped read would
    // take it as our invoice's first reminder.
    const db = fx.deps.store.db;
    db.pragma('foreign_keys = OFF');
    try {
      assert.ok(db.prepare("UPDATE dunning_item SET document_id = ?, level = 1, sent_at = '2026-07-15T08:00:00.000Z' WHERE workspace_id = ? AND run_id = ?").run(docId, other, theirRun).changes >= 1);
      db.prepare("UPDATE dunning_run SET run_date = '2026-07-01', status = 'sent' WHERE workspace_id = ? AND id = ?").run(other, theirRun);
    } finally {
      db.pragma('foreign_keys = ON');
    }
    const theirItem = db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ? LIMIT 1').get(other, theirRun).id;
    ctxAt({ deps: fx.deps, workspaceId: other }, LATER).audit.record({ entityKind: 'dunning_item', entityId: theirItem, action: 'refreeze_without_fee_redated', actor: 'user_1', at: LATER });
    for (const key of INTEREST_KEYS) {
      mustOk(asPerson(fx, 'settings_set', { key, value: otherValue(fx, key, { chf: '' }, other), reason: 'D252 Test', idempotencyKey: `o-int-${key}` }, other), `their ${key}`);
    }
    const decided = approve(fx, actionId);
    assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
    assert.equal(rowOf(fx, actionId).pin_digest, pinned);
  } finally {
    fx.deps.store.close();
  }
});

// --- D255 item 3: the default template an issue freezes is part of what it approved --------------------------------

/**
 * An issue freezes the kind's default template onto what it issues (G05, `freezeRenderedTemplate`): its footer (often
 * the bank details), its language rule and its line columns. So an edit of that template, another default or an
 * archive after the proposal makes the approval ask again; a rename (on no document) and a template of another kind
 * do not. Every verb that issues a draft of a kind G05 freezes is covered.
 * @type {Record<string, string>}
 */
const TEMPLATE_KINDS = { issue_invoice: 'invoice', issue_dunning_run: 'dunning_run', issue_credit_note: 'credit_note', quotes_send: 'quote', transition_document: 'quote' };

/** A default template of `kind` with a footer, created and made the default by a person before the proposal. */
const withDefaultTemplate = (/** @type {string} */ kind) => /** @type {Prepare} */ ((fx) => {
  const created = mustOk(
    asPerson(fx, 'create_document_template', { documentKind: kind, name: 'Briefpapier', footerI18n: { 'de-CH': `Bank: ${PLAIN_IBAN}` }, languageMode: 'fixed', fixedLocale: 'de-CH', idempotencyKey: `tpl-${kind}` }),
    'the template',
  );
  mustOk(asPerson(fx, 'set_default_document_template', { documentKind: kind, templateId: created.template.templateId, idempotencyKey: `tpl-default-${kind}` }), 'the default');
  fx.templateId = created.template.templateId;
  fx.templateKind = kind;
});

/** @type {Record<string, (fx: any) => void>} */
const TEMPLATE_CHANGES = {
  "the default template's footer is edited (update_document_template)": (fx) => {
    mustOk(asPerson(fx, 'update_document_template', { templateId: fx.templateId, patch: { footerI18n: { 'de-CH': `Bank: ${OTHER_IBAN}` } }, idempotencyKey: 'tpl-edit' }), 'the edit');
  },
  'another template is made the default': (fx) => {
    const other = mustOk(asPerson(fx, 'create_document_template', { documentKind: fx.templateKind, name: 'Briefpapier neu', footerI18n: { 'de-CH': 'Neue Fusszeile' }, idempotencyKey: 'tpl-other' }), 'another template');
    mustOk(asPerson(fx, 'set_default_document_template', { documentKind: fx.templateKind, templateId: other.template.templateId, idempotencyKey: 'tpl-other-default' }), 'the new default');
  },
  'the default template is archived (the built-in layout applies)': (fx) => {
    mustOk(asPerson(fx, 'archive_document_template', { templateId: fx.templateId, idempotencyKey: 'tpl-archive' }), 'the archive');
  },
};
/** @type {Record<string, (fx: any) => void>} */
const TEMPLATE_SAME = {
  'the default template is renamed (its name is on no document)': (fx) => {
    mustOk(asPerson(fx, 'update_document_template', { templateId: fx.templateId, patch: { name: 'Briefpapier 2026' }, idempotencyKey: 'tpl-rename' }), 'the rename');
  },
  "a template of another kind is edited": (fx) => {
    const kind = fx.templateKind === 'delivery_note' ? 'quote' : 'delivery_note';
    const other = mustOk(asPerson(fx, 'create_document_template', { documentKind: kind, name: 'Andere Vorlage', idempotencyKey: 'tpl-kind' }), 'another kind');
    mustOk(asPerson(fx, 'update_document_template', { templateId: other.template.templateId, patch: { footerI18n: { 'de-CH': 'Andere Fusszeile' } }, idempotencyKey: 'tpl-kind-edit' }), 'its edit');
  },
};

for (const [verb, kind] of Object.entries(TEMPLATE_KINDS)) {
  for (const [label, change] of Object.entries(TEMPLATE_CHANGES)) {
    test(`D255 item 3 ${verb}: ${label} after the proposal, and the approval refuses vorschlag_stale and issues nothing`, () => {
      assertStaleAfter(verb, label, change, withDefaultTemplate(kind));
    });
  }
  for (const [label, change] of Object.entries(TEMPLATE_SAME)) {
    test(`D255 item 3 ${verb}: ${label} after the proposal, and the approval still issues`, () => {
      assertRunsAfter(verb, label, change, withDefaultTemplate(kind));
    });
  }
}
test('D255 item 3: an approved issue froze the default template the proposal pinned (the premise of the pin)', () => {
  for (const [verb, kind] of /** @type {[string, string][]} */ ([['issue_invoice', 'invoice'], ['issue_dunning_run', 'dunning_run']])) {
    const { fx, input, actionId } = proposed(verb, withDefaultTemplate(kind));
    try {
      mustOk(approve(fx, actionId), verb);
      const table = verb === 'issue_invoice' ? 'document' : 'dunning_run';
      const id = verb === 'issue_invoice' ? input.invoiceId : input.runId;
      assert.equal(fx.deps.store.db.prepare(`SELECT rendered_template_id AS t FROM ${table} WHERE id = ?`).get(id).t, fx.templateId, `${verb} froze the default template`);
    } finally {
      fx.deps.store.close();
    }
  }
});

// --- D255 item 2: a fee reversal asks again when the letter left, or started to leave, after the proposal -------

/**
 * `dunning_fee_reverse` re-issues only the letters nothing of which has left (D174: no `sent_at`, no `dispatching`), and
 * a letter that left keeps demanding the fee the reversal takes out of the books. So the state of every letter is part
 * of what the person approved: a letter sent, or a send on the wire, after the proposal makes the approval ask again.
 * A send that reached no one (no email, a refused transport) leaves the letter unsent, and the proposal valid.
 */
const entriesOf = (/** @type {any} */ fx) => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(fx.workspaceId).n;
/** @type {Record<string, (fx: any, input: Record<string, any>) => void>} */
const LETTER_LEFT = {
  'a person sends the letter': (fx, input) => {
    fx.deps.emailRelay = { send: () => ({ ok: true }) };
    const sent = mustOk(asPerson(fx, 'send_dunning_run', { runId: input.runId, confirmed: true, idempotencyKey: 'fr-send' }), 'the send');
    assert.equal(sent.transmitted, 1, 'the letter left (the premise)');
  },
  "a send is on the wire (the letter's dispatching marker, its outcome unknown)": (fx, input) => {
    assert.ok(fx.deps.store.db.prepare("UPDATE dunning_item SET send_error = 'dispatching' WHERE workspace_id = ? AND run_id = ? AND sent_at IS NULL").run(fx.workspaceId, input.runId).changes >= 1);
  },
};
/** @type {Record<string, (fx: any, input: Record<string, any>) => void>} */
const LETTER_STAYED = {
  'a send whose transport refused the letter (nothing left)': (fx, input) => {
    fx.deps.emailRelay = { send: () => ({ ok: false, reason: 'smtp_down' }) };
    const sent = mustOk(asPerson(fx, 'send_dunning_run', { runId: input.runId, confirmed: true, idempotencyKey: 'fr-send-failed' }), 'the send attempt');
    assert.equal(sent.transmitted, 0, 'nothing left (the premise)');
  },
  // The debtor's email is pinned with the run, so the scenario clears it before the proposal (`reverseWithoutEmail`).
  'a send that found no email for the debtor (nothing left)': (fx, input) => {
    fx.deps.emailRelay = { send: () => ({ ok: true }) };
    const sent = mustOk(asPerson(fx, 'send_dunning_run', { runId: input.runId, confirmed: true, idempotencyKey: 'fr-send-noemail' }), 'the send attempt');
    assert.equal(sent.transmitted, 0, 'nothing left (the premise)');
  },
};
/** The fee-reverse world with the debtor's email cleared before the proposal (a send then reaches no one). */
const /** @type {Scenario} */ reverseWithoutEmail = (fx) => {
  const input = SCENARIOS.dunning_fee_reverse(fx);
  const debtor = fx.deps.store.db.prepare('SELECT debtor_id FROM dunning_item WHERE run_id = ? LIMIT 1').get(input.runId).debtor_id;
  assert.equal(fx.deps.store.db.prepare('UPDATE contact SET email = NULL WHERE workspace_id = ? AND id = ?').run(fx.workspaceId, debtor).changes, 1);
  return input;
};

for (const [label, change] of Object.entries(LETTER_LEFT)) {
  test(`D255 item 2: dunning_fee_reverse, and ${label} after the proposal: the approval refuses vorschlag_stale and reverses nothing`, () => {
    const { fx, input, actionId } = proposed('dunning_fee_reverse');
    try {
      change(fx, input);
      const entries = entriesOf(fx);
      const decided = approve(fx, actionId);
      assert.equal(decided.error, 'vorschlag_stale', `${label}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.equal(entriesOf(fx), entries, 'no mirror was posted');
      assert.equal(rowOf(fx, actionId).status, 'stale');
    } finally {
      fx.deps.store.close();
    }
  });
}
for (const [label, change] of Object.entries(LETTER_STAYED)) {
  test(`D255 item 2: dunning_fee_reverse, and ${label} after the proposal: the approval still reverses`, () => {
    const { fx, input, actionId } = proposed('dunning_fee_reverse', undefined, label.includes('no email') ? reverseWithoutEmail : undefined);
    try {
      change(fx, input);
      const decided = approve(fx, actionId);
      assert.equal(decided.ok, true, `${label}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.ok(decided.result.lettersReissuedItemIds.length > 0, 'the unsent letter was re-issued without the fee');
    } finally {
      fx.deps.store.close();
    }
  });
}
test('D255 item 2: dunning_fee_reverse of a run whose letter left BEFORE the proposal, nothing sent since: the approval still reverses', () => {
  /** @type {Scenario} */
  const sentFirst = (fx) => {
    const input = SCENARIOS.dunning_fee_reverse(fx);
    LETTER_LEFT['a person sends the letter'](fx, input);
    return input;
  };
  const { fx, actionId } = proposed('dunning_fee_reverse', undefined, sentFirst);
  try {
    const decided = approve(fx, actionId);
    assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
    assert.equal(decided.result.lettersSent, 1, 'the letter had left (the premise)');
    assert.deepEqual(decided.result.lettersReissuedItemIds, [], 'nothing was left to re-issue');
  } finally {
    fx.deps.store.close();
  }
});

// --- D252 critic F4: no tolerance for a key or a column this build lacks -----------------------------------------

test('D252 critic F4: every setting key a pin digests is in the registry, and the D251 column is in the schema', () => {
  for (const [kind, spec] of Object.entries(pinModule.PIN_RECORDS)) {
    for (const key of /** @type {any} */ (spec).settings ?? []) assert.notEqual(settingDef(key), undefined, `${kind}: ${key} is a registry key`);
  }
  const fx = fixture();
  try {
    const columns = fx.deps.store.db.prepare('PRAGMA table_info(dunning_item)').all().map((/** @type {any} */ c) => c.name);
    assert.ok(columns.includes('reminder_account'), 'a fresh book has dunning_item.reminder_account (D251)');
  } finally {
    fx.deps.store.close();
  }
});

test('D252 critic F4: a pinned key the registry does not know (renamed, or never added) throws instead of dropping out of the digest', () => {
  const { fx, input } = proposed('issue_invoice');
  const records = /** @type {any} */ (pinModule.PIN_RECORDS);
  const saved = records.invoice_account_settings;
  try {
    const ctx = ctxAt(fx, '2026-07-16T09:00:00.000Z');
    assert.ok(pinModule.pinFor(ctx, 'issue_invoice', input), 'the pin computes (the premise)');
    records.invoice_account_settings = { ...saved, settings: [...saved.settings, 'invoices.no_such_key'] };
    assert.throws(() => pinModule.pinFor(ctx, 'issue_invoice', input), /invoices\.no_such_key/, 'an unknown key fails loud');
  } finally {
    records.invoice_account_settings = saved;
    fx.deps.store.close();
  }
});

// --- §H-TENANT: another workspace's changes never stale this one -------------------------------------------

/** @type {[string, Prepare | undefined, Scenario | undefined][]} */
const TENANT_CASES = [
  ['issue_dunning_run', undefined, undefined],
  // D252 critic F3: the narrowed account reads (the mapped account, the run's currencies, a frozen D251 account).
  ['issue_invoice', mapChf, undefined],
  ['send_dunning_run', mapChf, undefined],
  ['dunning_fee_reverse', mapChf, d251FeeRun],
  ['send_dunning_run', undefined, undefined],
  ['issue_invoice', undefined, undefined],
  ['send_invoice', legacyLive, undefined],
  // D252 after D251: the acts that read the re-issue keys.
  ['dunning_fee_reverse', undefined, undefined],
  ['send_dunning_run', undefined, legacyStornoSend],
  // D252: the fee and the date a re-issue rewrites.
  ['send_dunning_run', undefined, feeRunSend],
];

test("D252 §H-TENANT: another workspace's bank accounts, company IBAN, account keys, re-issue keys and frozen items never stale this workspace's proposals", () => {
  for (const [verb, prepare, scenario] of TENANT_CASES) {
    const { fx, box, actionId } = proposed(verb, prepare, scenario);
    try {
      const pinned = rowOf(fx, actionId).pin_digest;
      // A second book in the same store, with its own dunning world, accounts and keys.
      const other = mintWorkspace(fx.deps, 'Andere Buchhaltung AG', 'ws-other').workspaceId;
      const otherFx = { deps: fx.deps, workspaceId: other, accId: (/** @type {string} */ n) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, n).id, call: (/** @type {string} */ name, /** @type {any} */ i) => getAction(name).run(fx.deps, { workspaceId: other, ...i }) };
      const relay = fx.deps.emailRelay;
      const { confirmed: _c, ...otherRun } = SCENARIOS.send_dunning_run(otherFx);
      fx.deps.emailRelay = relay;
      const theirs = seedBankAccounts(fx, other, 'other');
      mustOk(asPerson(fx, 'archive_bank_account', { bankAccountId: theirs.eur, idempotencyKey: 'o-archive' }, other), 'their archive');
      mustOk(asPerson(fx, 'update_bank_account', { bankAccountId: theirs.chf, iban: 'CH44 3199 9123 0008 8901 2', idempotencyKey: 'o-iban' }, other), 'their iban');
      mustOk(
        asPerson(fx, 'set_creditor_profile', { creditorName: 'Andere Buchhaltung AG', address: { street: 'Seeweg', buildingNo: '2', zip: '6000', town: 'Luzern', country: 'CH' }, qrIban: PLAIN_IBAN }, other),
        'their company IBAN',
      );
      for (const key of [...ACCOUNT_KEYS, ...REISSUE_KEYS, ...INTEREST_KEYS]) {
        // The mapping names their CHF account, which their IBAN change above turned into a QR-IBAN (CHF only).
        const changed = mustOk(asPerson(fx, 'settings_set', { key, value: otherValue(fx, key, theirs, other), reason: 'D252 Test', idempotencyKey: `o-${key}` }, other), `their ${key}`);
        assert.equal(changed.changed, true, `their ${key} changed (the premise)`);
      }
      const theirItems = fx.deps.store.db
        .prepare("UPDATE dunning_item SET party_snapshot = '{\"v\":1}', reminder_account = '{\"rule\":\"legacy\"}', demanded_fee_minor = 777 WHERE workspace_id = ? AND run_id = ?")
        .run(other, otherRun.runId).changes;
      assert.ok(theirItems >= 1, 'their items changed (the premise)');
      // Their letter re-dated a later day (the audit row `letterDateOf` reads), in their own book.
      const theirItem = fx.deps.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ? LIMIT 1').get(other, otherRun.runId).id;
      ctxAt({ deps: fx.deps, workspaceId: other }, LATER).audit.record({ entityKind: 'dunning_item', entityId: theirItem, action: 'refreeze_without_fee_redated', actor: 'user_1', at: LATER });
      // This workspace's own pin reads exactly what it read at the proposal.
      const decided = approve(fx, actionId);
      assert.equal(decided.ok, true, `${verb}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.equal(rowOf(fx, actionId).status, 'executed', verb);
      assert.equal(rowOf(fx, actionId).pin_digest, pinned, verb);
      if (verb.startsWith('send_')) assert.ok(box.length > 0, `${verb}: the letter left`);
    } finally {
      fx.deps.store.close();
    }
  }
});

// --- the release refusal, through the MCP door and the REST twin --------------------------------------------

test('D252: the stale refusal has one shape through the REST twin (handleRest) and the MCP door (callTool), and the queue lists the row as stale', () => {
  const change = BANK_CHANGES['the mapped CHF account is archived'].change;
  // The REST twin.
  {
    const { fx, accounts, input, actionId } = proposed('send_dunning_run', mapChf);
    try {
      change(fx, accounts, input);
      const res = approveRest(fx, actionId);
      const body = /** @type {Body} */ (res.body);
      assert.ok(res.status >= 400 && res.status < 500, `a client error status, got ${res.status}`);
      assert.equal(body.ok, false);
      assert.equal(body.error, 'vorschlag_stale');
      assert.equal(body.actionId, actionId);
      assert.equal(body.actionTool, 'send_dunning_run');
      assert.deepEqual(body.message, VORSCHLAG_STALE_MESSAGE);
      const listed = /** @type {Body} */ (handleRest('list_drafted_actions', { workspaceId: fx.workspaceId, status: 'stale' }, studio(fx)).body);
      assert.ok(JSON.stringify(listed).includes(actionId), `the queue lists the stale row: ${JSON.stringify(listed).slice(0, 300)}`);
      // A second click answers the same refusal and still runs nothing.
      assert.equal(approve(fx, actionId).error === 'vorschlag_stale' || rowOf(fx, actionId).status === 'stale', true);
    } finally {
      fx.deps.store.close();
    }
  }
  // The MCP door.
  {
    const { fx, accounts, input, actionId } = proposed('issue_dunning_run', mapChf);
    try {
      change(fx, accounts, input);
      const result = callTool(studio(fx), 'approve_drafted_action', { workspaceId: fx.workspaceId, actionId });
      assert.equal(result.isError, true, 'the MCP result is marked as a refusal');
      const body = JSON.parse(result.content[0].text);
      assert.equal(body.ok, false);
      assert.equal(body.error, 'vorschlag_stale');
      assert.equal(body.actionId, actionId);
      assert.equal(body.actionTool, 'issue_dunning_run');
      assert.deepEqual(body.message, VORSCHLAG_STALE_MESSAGE);
      assert.equal(rowOf(fx, actionId).status, 'stale');
      assert.equal(fx.deps.store.db.prepare('SELECT status FROM dunning_run WHERE id = ?').get(input.runId).status, 'proposed', 'the run was not issued');
    } finally {
      fx.deps.store.close();
    }
  }
});

test('D252: a legacy_live send_invoice, a dunning_fee_reverse, a legacy-Storno send, the send of a re-issued letter and an issue under changed interest inputs refuse in the same shape through the REST twin and the MCP door', () => {
  const archived = BANK_CHANGES['the mapped CHF account is archived'].change;
  /** @type {[string, Prepare | undefined, Scenario | undefined, Function][]} */
  const cases = [
    ['send_invoice', WORLDS.send_invoice.mapped.prepare, undefined, archived],
    ['dunning_fee_reverse', mapChf, d251FeeRun, archived],
    // D252 after D251: the re-issue keys.
    ['dunning_fee_reverse', undefined, undefined, REISSUE_CHANGES['the setting dunning.letter_date is changed']],
    ['dunning_fee_reverse', undefined, undefined, REISSUE_CHANGES['the setting dunning.refreeze is changed']],
    ['send_dunning_run', undefined, legacyStornoSend, REISSUE_CHANGES['the setting dunning.letter_date is changed']],
    ['send_dunning_run', undefined, legacyStornoSend, REISSUE_CHANGES['the setting dunning.refreeze is changed']],
    // D252: the fee and the date a re-issue rewrites.
    ['send_dunning_run', undefined, feeRunSend, LETTER_CHANGES['a person reverses the fee under dunning.letter_date = today, a later day (the letter loses its fee and is re-dated)']],
    // D252: the interest note an issue restates.
    ['issue_dunning_run', undefined, undefined, INTEREST_CHANGES['the setting dunning.interest_from is changed']],
    ['issue_dunning_run', undefined, undefined, INTEREST_CHANGES['the setting dunning.interest_first_reminder is changed']],
    // D252: the first reminder the note counts from.
    ['issue_dunning_run', undefined, interestWorld({ interestFrom: 'first_reminder' }), sendFirstAt(SECOND_RUN_AT)],
  ];
  for (const [verb, prepare, scenario, change] of cases) {
    for (const door of ['rest', 'mcp']) {
      const { fx, accounts, input, box, actionId } = proposed(verb, prepare, scenario);
      try {
        change(fx, accounts, input);
        const before = actState(fx, input, box);
        let body;
        if (door === 'rest') {
          const res = approveRest(fx, actionId);
          assert.ok(res.status >= 400 && res.status < 500, `${verb}: a client error status, got ${res.status}`);
          body = /** @type {Body} */ (res.body);
        } else {
          const result = callTool(studio(fx), 'approve_drafted_action', { workspaceId: fx.workspaceId, actionId });
          assert.equal(result.isError, true, `${verb}: the MCP result is marked as a refusal`);
          body = JSON.parse(result.content[0].text);
        }
        assert.equal(body.ok, false);
        assert.equal(body.error, 'vorschlag_stale', `${verb} via ${door}: ${JSON.stringify(body).slice(0, 300)}`);
        assert.equal(body.actionId, actionId);
        assert.equal(body.actionTool, verb);
        assert.deepEqual(body.message, VORSCHLAG_STALE_MESSAGE);
        assert.equal(rowOf(fx, actionId).status, 'stale');
        assert.equal(actState(fx, input, box), before, `${verb} via ${door}: nothing ran`);
      } finally {
        fx.deps.store.close();
      }
    }
  }
});

// --- D255 round 2 (critic F1): a send drafted before its issue pins every input the issue fills an item from ---------

/**
 * The D255 item 1 intent digest reads an item's `reminder_account` as the intent the draft carried when it is what the
 * issue computes now. That is sound only when every input of that computation is pinned with the SEND itself, and so
 * for every other column the issue fills. Round 2 found three inputs a send did not pin: the D251 modes
 * (`dunning.legacy_reminder_account`, `dunning.reminder_account_after_cutover`), the default `dunning_run` template the
 * issue freezes, and the interest keys. So a person who changed one of them and issued the run directly made the
 * agent's send mail a letter the approval never saw (the critic's reproduction: a EUR letter with no payment part).
 * Each variant stales the send, including a change made and undone around the issue (the letter keeps what the issue
 * froze), while the natural pair (nothing changed) still sends.
 */

/** The day the critic's run is proposed: after the SIX IG v2.4 cutover (14.11.2026), a QR-IBAN no longer carries EUR. */
const AFTER_CUTOVER = '2026-11-20T09:00:00.000Z';

/** The agent drafts the issue and the send of one proposed run (its natural pair); a relay records every letter. */
function draftPair(/** @type {any} */ fx, /** @type {string} */ runId) {
  const box = /** @type {string[]} */ ([]);
  fx.deps.emailRelay = { send: (/** @type {any} */ m) => (box.push(m.to), { ok: true }) };
  const issue = /** @type {Body} */ (handleRest('issue_dunning_run', { workspaceId: fx.workspaceId, runId, idempotencyKey: 'r2-issue' }, agent(fx)).body);
  const send = /** @type {Body} */ (handleRest('send_dunning_run', { workspaceId: fx.workspaceId, runId, confirmed: true, idempotencyKey: 'r2-send' }, agent(fx)).body);
  assert.equal(issue.drafted && send.drafted, true, `both are drafted (the premise): ${JSON.stringify([issue, send]).slice(0, 300)}`);
  return { box, issueId: /** @type {string} */ (issue.actionId), sendId: /** @type {string} */ (send.actionId) };
}

/**
 * The critic's world: the CHF world's invoice and a EUR invoice issued in July on the QR-IBAN profile (its QRR payment
 * part frozen; `legacy` drops the snapshot, an invoice issued before S1a), then on 20.11.2026 a proposed run over both.
 * @param {{ legacy?: boolean }} opts
 */
function cutoverWorld(opts = {}) {
  const fx = fixture();
  const accounts = seedBankAccounts(fx);
  SCENARIOS.propose_dunning_run(fx);
  eurRate(fx);
  const doc = mustOk(
    asPerson(fx, 'create_document', { type: 'invoice', contactId: customerOf(fx), currency: 'EUR', dueDate: '2026-06-01', lines: [{ description: 'Beratung EU', unitPriceMinor: 80000, taxCode: 'UST81' }], idempotencyKey: 'cw-eur' }),
    'the EUR invoice',
  );
  mustOk(asPerson(fx, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'cw-eur-issue' }), 'the EUR invoice is issued in July');
  if (opts.legacy === true) legacyLive(fx, { invoiceId: doc.document.id });
  fx.deps.clock = fixedClock(AFTER_CUTOVER);
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'cw-propose' }), 'the run');
  const runId = /** @type {string} */ (run.runId);
  assert.ok(fx.deps.store.db.prepare("SELECT 1 FROM dunning_item WHERE run_id = ? AND currency = 'EUR'").get(runId) !== undefined, 'the run dunns the EUR invoice (the premise)');
  return { fx, accounts, runId, ...draftPair(fx, runId) };
}

/** The CHF world (`SCENARIOS.propose_dunning_run`) with a proposed run; `prepare` runs before the proposal. */
function chfWorld(/** @type {{ prepare?: (fx: any) => void }} */ opts = {}) {
  const fx = fixture();
  const accounts = seedBankAccounts(fx);
  SCENARIOS.propose_dunning_run(fx);
  opts.prepare?.(fx);
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'chf-propose' }), 'the run');
  const runId = /** @type {string} */ (run.runId);
  return { fx, accounts, runId, ...draftPair(fx, runId) };
}

/** The second-level run with an interest note (`interestWorld`), proposed on 20.08.2026. */
function interestPair(/** @type {{ interestFrom?: string, which?: string }} */ opts = {}) {
  const fx = fixture();
  const accounts = seedBankAccounts(fx);
  const { runId } = interestWorld(opts)(fx);
  assert.ok(pinModule.interestStartsOf(ctxAt(fx, SECOND_RUN_AT), runId).length > 0, 'a note runs on the proposed run (the premise)');
  return { fx, accounts, runId, ...draftPair(fx, runId) };
}

/** A person issues the run directly (no Vorschlag), at the fixture's clock. */
const personIssues = (/** @type {any} */ fx, /** @type {string} */ runId) =>
  mustOk(asPerson(fx, 'issue_dunning_run', { runId, confirmed: true, idempotencyKey: 'r2-person-issue' }), 'the person issues the run');
const setKey = (/** @type {any} */ fx, /** @type {string} */ key, /** @type {unknown} */ value, /** @type {string} */ idem) => {
  const r = mustOk(asPerson(fx, 'settings_set', { key, value, reason: 'D255 Test', idempotencyKey: idem }), `${key} = ${value}`);
  assert.equal(r.changed, true, `${key} changed (the premise)`);
};
const eurItem = (/** @type {any} */ fx, /** @type {string} */ runId) =>
  fx.deps.store.db.prepare("SELECT reminder_account, interest_from, deadline_days FROM dunning_item WHERE run_id = ? AND currency = 'EUR'").get(runId);

/** A default `dunning_run` template with a footer that carries the bank details, made by a person before the proposal. */
const dunningTemplate = (/** @type {any} */ fx) => withDefaultTemplate('dunning_run')(fx, {}, { chf: '', eur: '' });
const editFooter = (/** @type {any} */ fx, /** @type {string} */ iban, /** @type {string} */ idem) =>
  mustOk(asPerson(fx, 'update_document_template', { templateId: fx.templateId, patch: { footerI18n: { 'de-CH': `Bank: ${iban}` } }, idempotencyKey: idem }), 'the footer edit');

/** The dunning setup with a level-1 deadline of `days`, no fee and no interest note. */
const deadlineSetup = (/** @type {any} */ fx, /** @type {number} */ days, /** @type {string} */ idem) =>
  mustOk(
    asPerson(fx, 'set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 0, deadlineDays: days },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: idem,
    }),
    'the dunning setup',
  );

/**
 * Each: a world, then a person's change after the drafts, the person's own issue and, for the made-and-undone ones,
 * the change undone after the issue. The agent's send must then refuse `vorschlag_stale`.
 * @type {Record<string, { world: () => any, change: (w: any) => void }>}
 */
const ROUND2_STALE = {
  "(the critic's reproduction) dunning.reminder_account_after_cutover = frozen, then the person issues: the EUR letter would carry no payment part": {
    world: () => cutoverWorld(),
    change: (w) => {
      setKey(w.fx, 'dunning.reminder_account_after_cutover', 'frozen', 'r2-cut');
      personIssues(w.fx, w.runId);
      assert.equal(JSON.parse(eurItem(w.fx, w.runId).reminder_account).mode, 'frozen', 'the EUR item froze the mode the person set (the premise)');
    },
  },
  'dunning.legacy_reminder_account = profile_only on a legacy_live EUR invoice, then the person issues': {
    world: () => cutoverWorld({ legacy: true }),
    change: (w) => {
      setKey(w.fx, 'dunning.legacy_reminder_account', 'profile_only', 'r2-legacy');
      personIssues(w.fx, w.runId);
      assert.equal(JSON.parse(eurItem(w.fx, w.runId).reminder_account).mode, 'profile_only', 'the EUR item froze the mode the person set (the premise)');
    },
  },
  "the default dunning_run template's footer is edited, then the person issues": {
    world: () => chfWorld({ prepare: dunningTemplate }),
    change: (w) => {
      editFooter(w.fx, OTHER_IBAN, 'r2-tpl');
      personIssues(w.fx, w.runId);
    },
  },
  'dunning.interest_from is changed, then the person issues (the note starts elsewhere)': {
    world: () => interestPair(),
    change: (w) => {
      setKey(w.fx, 'dunning.interest_from', 'due_date', 'r2-int');
      personIssues(w.fx, w.runId);
    },
  },
  'dunning.interest_first_reminder is changed, then the person issues': {
    world: () => interestPair({ interestFrom: 'first_reminder' }),
    change: (w) => {
      setKey(w.fx, 'dunning.interest_first_reminder', 'sent', 'r2-which');
      personIssues(w.fx, w.runId);
    },
  },
  // Made and undone around the issue: the inputs read the same at both ends, the letter keeps what the issue froze.
  'dunning.reminder_account_after_cutover = frozen, the person issues, then the key is reset': {
    world: () => cutoverWorld(),
    change: (w) => {
      setKey(w.fx, 'dunning.reminder_account_after_cutover', 'frozen', 'r2-cut-aba');
      personIssues(w.fx, w.runId);
      mustOk(asPerson(w.fx, 'settings_reset', { key: 'dunning.reminder_account_after_cutover', reason: 'D255 Test', idempotencyKey: 'r2-cut-reset' }), 'the reset');
    },
  },
  "the template's footer is edited, the person issues, then the edit is undone": {
    world: () => chfWorld({ prepare: dunningTemplate }),
    change: (w) => {
      editFooter(w.fx, OTHER_IBAN, 'r2-tpl-aba');
      personIssues(w.fx, w.runId);
      editFooter(w.fx, PLAIN_IBAN, 'r2-tpl-undo');
    },
  },
  'dunning.interest_from is changed, the person issues, then the key is reset': {
    world: () => interestPair(),
    change: (w) => {
      setKey(w.fx, 'dunning.interest_from', 'due_date', 'r2-int-aba');
      personIssues(w.fx, w.runId);
      mustOk(asPerson(w.fx, 'settings_reset', { key: 'dunning.interest_from', reason: 'D255 Test', idempotencyKey: 'r2-int-reset' }), 'the reset');
    },
  },
  // The note's start is digested itself, not only through its figure: here the figure is written back to the draft's
  // (as a small principal would round both to one figure), and the letter's "seit" still moved.
  "dunning.interest_from is changed, the person issues, and the note's figure equals the draft's (only its start moved)": {
    world: () => interestPair(),
    change: (w) => {
      const db = w.fx.deps.store.db;
      const drafted = db.prepare('SELECT id, interest_minor, interest_from FROM dunning_item WHERE run_id = ?').all(w.runId);
      setKey(w.fx, 'dunning.interest_from', 'due_date', 'r2-int-same');
      personIssues(w.fx, w.runId);
      for (const d of drafted) {
        const now = db.prepare('SELECT interest_from FROM dunning_item WHERE id = ?').get(d.id);
        assert.notEqual(now.interest_from, d.interest_from, 'the note starts elsewhere (the premise)');
        db.prepare('UPDATE dunning_item SET interest_minor = ? WHERE id = ?').run(d.interest_minor, d.id);
      }
    },
  },
  'a partial credit note is issued on the dunned invoice, then the person issues (the open amount stands, the principal the letter prints moves)': {
    world: () => chfWorld(),
    change: (w) => {
      const db = w.fx.deps.store.db;
      const drafted = db.prepare('SELECT document_id, overdue_minor, principal_minor FROM dunning_item WHERE run_id = ?').get(w.runId);
      const cn = mustOk(asPerson(w.fx, 'create_credit_note', { fromInvoiceId: drafted.document_id, mode: 'partial', amountMinor: 10000, idempotencyKey: 'r2-cn' }), 'the credit note');
      mustOk(asPerson(w.fx, 'issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: 'r2-cn-issue' }), 'its issue');
      personIssues(w.fx, w.runId);
      const issued = db.prepare('SELECT overdue_minor, principal_minor FROM dunning_item WHERE run_id = ?').get(w.runId);
      assert.equal(issued.overdue_minor, drafted.overdue_minor, 'the open amount stands (the premise)');
      assert.ok(issued.principal_minor < drafted.principal_minor, 'the principal moved (the premise)');
    },
  },
  "the level-1 deadline is changed, the person issues, then the setup is set back (the letter's 'zahlbar bis' moved)": {
    world: () => chfWorld({ prepare: (fx) => deadlineSetup(fx, 10, 'r2-dl-0') }),
    change: (w) => {
      deadlineSetup(w.fx, 30, 'r2-dl-1');
      personIssues(w.fx, w.runId);
      assert.equal(w.fx.deps.store.db.prepare('SELECT deadline_days FROM dunning_item WHERE run_id = ? LIMIT 1').get(w.runId).deadline_days, 30, 'the item froze the changed deadline (the premise)');
      deadlineSetup(w.fx, 10, 'r2-dl-2');
    },
  },
};
for (const [label, { world, change }] of Object.entries(ROUND2_STALE)) {
  test(`D255 round 2 F1: the agent drafts the issue and the send, ${label}: approving the send refuses vorschlag_stale and sends nothing`, () => {
    const w = world();
    try {
      change(w);
      const decided = approve(w.fx, w.sendId);
      assert.equal(decided.error, 'vorschlag_stale', `${label}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.deepEqual(w.box, [], 'no letter left');
      assert.equal(rowOf(w.fx, w.sendId).status, 'stale');
    } finally {
      w.fx.deps.store.close();
    }
  });
}

/** The natural pair in every world above, nothing changed: approve the issue, approve the send, the letter leaves. */
const ROUND2_NATURAL = {
  'the cutover world (a EUR letter after 14.11.2026, its account resolved under the default mode)': () => cutoverWorld(),
  'the cutover world with a legacy_live EUR invoice': () => cutoverWorld({ legacy: true }),
  'a default dunning_run template': () => chfWorld({ prepare: dunningTemplate }),
  'an interest note on a second-level run': () => interestPair(),
  'an interest note counted from the first reminder': () => interestPair({ interestFrom: 'first_reminder' }),
  'a level-1 deadline set by the person': () => chfWorld({ prepare: (fx) => deadlineSetup(fx, 10, 'r2-dl-n') }),
};
for (const [label, world] of Object.entries(ROUND2_NATURAL)) {
  test(`D255 round 2: the natural pair (${label}), nothing changed: the issue and then the send are approved and the letter leaves`, () => {
    const w = world();
    try {
      mustOk(approve(w.fx, w.issueId), 'the issue');
      const decided = approve(w.fx, w.sendId);
      assert.equal(decided.ok, true, `the send drafted with its issue: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.equal(rowOf(w.fx, w.sendId).status, 'executed');
      assert.ok(w.box.length > 0, 'the letter left');
    } finally {
      w.fx.deps.store.close();
    }
  });
}

/** The keys a send pins since D255 round 2, set to the values already in force. */
const setNewSendKeysToValuesInForce = (/** @type {any} */ fx) => {
  for (const key of ['dunning.legacy_reminder_account', 'dunning.reminder_account_after_cutover', ...INTEREST_KEYS]) {
    mustOk(asPerson(fx, 'settings_set', { key, value: settingDef(key).default, reason: 'D255 Test', idempotencyKey: `r2-same-${key}` }), key);
  }
};

// The false-staleness list, re-measured on the natural pair (the send drafted before its issue), the surface round 2
// widened: none of these changes the letter, so the issue and then the send are approved and the letter leaves.
for (const [label, change] of Object.entries({ ...NOT_CONTENT, 'the D251 modes and the interest keys are set to the values in force': setNewSendKeysToValuesInForce })) {
  test(`D255 round 2: the natural pair, and ${label} between the drafts and the approvals: both still run (no false staleness)`, () => {
    const w = chfWorld();
    try {
      change(w.fx, w.accounts, { runId: w.runId });
      mustOk(approve(w.fx, w.issueId), 'the issue');
      const decided = approve(w.fx, w.sendId);
      assert.equal(decided.ok, true, `${label}: ${JSON.stringify(decided).slice(0, 300)}`);
      assert.ok(w.box.length > 0, 'the letter left');
    } finally {
      w.fx.deps.store.close();
    }
  });
}
test('D255 round 2: a send of an issued run, and the D251 modes and the interest keys set to the values in force: the approval still sends', () => {
  assertRunsAfter('send_dunning_run', 'the keys are set to the values in force', setNewSendKeysToValuesInForce);
});

test("D255 round 2: the critic's world, its premise: under the default mode the EUR item froze the EUR account, under frozen it froze none", () => {
  for (const mode of ['currency_account', 'frozen']) {
    const w = cutoverWorld();
    try {
      if (mode === 'frozen') setKey(w.fx, 'dunning.reminder_account_after_cutover', 'frozen', 'r2-premise');
      personIssues(w.fx, w.runId);
      const held = JSON.parse(eurItem(w.fx, w.runId).reminder_account);
      assert.equal(held.mode, mode);
      if (mode === 'currency_account') assert.equal(held.iban, OTHER_IBAN.replace(/ /g, ''), 'the EUR account carries the EUR letter');
      else assert.equal(held.iban, undefined, 'no account: the letter has no payment part');
    } finally {
      w.fx.deps.store.close();
    }
  }
});

test('D255 round 2: a send of an ISSUED run is not staled by a template edit (its letter renders the snapshot the issue froze)', () => {
  assertRunsAfter('send_dunning_run', 'the default template is edited', (/** @type {any} */ fx) => editFooter(fx, OTHER_IBAN, 'r2-issued-tpl'), undefined, (fx) => {
    dunningTemplate(fx);
    return SCENARIOS.send_dunning_run(fx);
  });
});

// --- D255 round 2 (critic F2): a recovery issue freezes no template, so it does not pin one --------------------------

/** A fee-bearing run issued in a locked July (the fee skipped by name, C8) under a default template, then July reopened. */
const /** @type {Scenario} */ recoveryIssue = (fx) => {
  SCENARIOS.propose_dunning_run(fx);
  dunningTemplate(fx);
  feeSetup(fx, 'rec-fee');
  mustOk(asPerson(fx, 'lock_period', { period: '2026-07', kind: 'hard', idempotencyKey: 'rec-lock' }), 'the lock');
  const run = mustOk(asPerson(fx, 'propose_dunning_run', { idempotencyKey: 'rec-propose' }), 'the run');
  const issued = mustOk(asPerson(fx, 'issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'rec-issue' }), 'the issue');
  assert.equal(issued.feeSkippedReason, 'period_locked', 'the fee was skipped (the premise)');
  assert.equal(fx.deps.store.db.prepare('SELECT rendered_template_id AS t FROM dunning_run WHERE id = ?').get(run.runId).t, fx.templateId, 'the issue froze the template (the premise)');
  mustOk(asPerson(fx, 'unlock_period', { period: '2026-07', idempotencyKey: 'rec-unlock' }), 'the unlock');
  return { workspaceId: fx.workspaceId, runId: run.runId, confirmed: true, idempotencyKey: 'rec-recover' };
};

test('D255 round 2 F2: a recovery issue of an issued run, and the default template edited after the proposal: the approval still books the skipped fee', () => {
  const { fx, input, actionId } = proposed('issue_dunning_run', undefined, recoveryIssue);
  try {
    editFooter(fx, OTHER_IBAN, 'rec-edit');
    const decided = approve(fx, actionId);
    assert.equal(decided.ok, true, JSON.stringify(decided).slice(0, 300));
    assert.equal(fx.deps.store.db.prepare('SELECT fee_skipped_reason AS r FROM dunning_run WHERE id = ?').get(input.runId).r, null, 'the skipped fee booked');
  } finally {
    fx.deps.store.close();
  }
});

test('D255 round 2 F2: a first issue still asks again when the default template is edited after the proposal', () => {
  assertStaleAfter('issue_dunning_run', 'the default template is edited', (/** @type {any} */ fx) => editFooter(fx, OTHER_IBAN, 'first-edit'), dunningTemplate);
});
