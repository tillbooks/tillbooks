// @ts-nocheck
// D250 (Verkauf live defect "a EUR invoice cannot be issued (QR rule)"): FROM THE SIX IG QR-BILL v2.4 CUTOVER
// (14.11.2026) A EUR INVOICE OF A COMPANY WHOSE PROFILE HOLDS A QR-IBAN IS PAID INTO ITS EUR ACCOUNT.
//
// v2.4 allows a EUR bill only as IBAN + SCOR or IBAN + no reference; the QR-IBAN and QRR are CHF only. Before
// D250 the issue writer read the profile IBAN alone, so a QR-IBAN profile refused every EUR invoice under the
// default `invoices.issue_without_payment_part = refuse`, although the book held a EUR account with a plain IBAN.
// `invoices.currency_account_fallback` (default `use`) names that one account; `off` is the behaviour before.
//
// Every scenario runs through the registry's own verbs (the MCP door), the headline one through `handleRest` too.
//
// SYNTHETIC BY CONSTRUCTION: "Muster Werkstatt GmbH" and "Beispiel Handel GmbH" are invented; the IBANs are the
// SIX sample QR-IBAN, the SIX sample plain IBAN and one other structurally valid synthetic CH IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { documentSnapshotOf } from '../../dist/core/sales/index.js';
import { currencyAccountFor, ibanCarryProblem } from '../../dist/core/sales/currencyAccount.js';
import { mintWorkspace } from '../api/support.mjs';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const OTHER_IBAN = 'CH9300762011623852957'; // a synthetic plain CH IBAN
const AFTER_CUTOVER = '2026-11-20T09:00:00.000Z';

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/** A NEW book (the default `refuse`), dated after the cutover, with a QR-IBAN profile and a EU customer. */
function world({ at = AFTER_CUTOVER, profileIban = QR_IBAN, name = 'Muster Werkstatt GmbH', key = 'ws' } = {}) {
  const store = new SqliteStore({ clock: fixedClock(at) });
  const deps = { store, clock: fixedClock(at), ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  unpinLegacyIssue(store.db, workspaceId); // a fresh workspace: the default `refuse` applies
  const call = (action, input) => getAction(action).run(deps, { workspaceId, ...input });
  ok(call('vat_seed_defaults', {}), 'vat');
  ok(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    call('set_creditor_profile', {
      creditorName: name,
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: profileIban,
    }),
    'creditor',
  );
  const day = at.slice(0, 10);
  ok(call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: day, source: 'manual', method: 'daily', idempotencyKey: `fx-${day}` }), 'fx');
  const c = ok(
    call('create_contact', {
      partyRole: 'customer',
      name: 'Beispiel Handel GmbH',
      address: { street: 'Hauptstrasse', houseNo: '7', zip: '10115', city: 'Berlin', country: 'DE' },
      email: 'buchhaltung@beispiel-handel.example',
      idempotencyKey: 'contact',
    }),
    'contact',
  );
  return { deps, workspaceId, accId, call, contactId: c.contact.id };
}

function bankAccount(w, { name, iban, currency, key }) {
  return ok(w.call('create_bank_account', { name, iban, currency, ledgerAccountId: w.accId('1020'), idempotencyKey: key }), key).bankAccountId;
}

function draft(w, key, currency = 'EUR', extra = {}) {
  return ok(
    w.call('create_document', {
      type: 'invoice',
      contactId: w.contactId,
      currency,
      ...extra,
      lines: [{ description: 'Restauration Kommode', unitPriceMinor: 120000, taxCode: 'UST81' }],
      idempotencyKey: `${key}-doc`,
    }),
    'create_document',
  ).document.id;
}

const payloadOf = (issued) => issued.qr.swissQrPayload.split('\r\n');
const snapOf = (w, id) => documentSnapshotOf(makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids }), id);
const count = (w, table) => w.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

test('THE DEFECT, MCP door: a EUR invoice on a QR-IBAN profile issues, paid into the EUR account with SCOR', () => {
  const w = world();
  const eur = bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const id = draft(w, 'e1');
  const issued = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'e1-issue' });
  assert.equal(issued.ok, true, `the EUR invoice issues: ${JSON.stringify(issued)}`);
  assert.equal(issued.qr.available, true, 'it carries a payment part');
  const p = payloadOf(issued);
  assert.equal(p[3], PLAIN_IBAN, 'the creditor account is the EUR account, never the QR-IBAN');
  assert.equal(p[19], 'EUR', 'Ccy');
  assert.equal(p[18], '1297.20', 'Amt: 1200.00 + 8.1 % VAT');
  assert.equal(p[27], 'SCOR', 'IG v2.4: a EUR bill pairs an IBAN with SCOR');
  const snap = snapOf(w, id);
  assert.equal(snap.bank.bankAccountId, eur);
  assert.equal(snap.bank.source, 'currency_account');
  assert.equal(snap.bank.isQrIban, false);
  // Idempotent: a replay with the same key adds no rows and serves the same frozen payment part.
  const rows = { entries: count(w, 'journal_entry'), snaps: w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM document_snapshot').get().n };
  const replay = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'e1-issue' });
  assert.equal(replay.qr.swissQrPayload, issued.qr.swissQrPayload);
  assert.equal(count(w, 'journal_entry'), rows.entries);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM document_snapshot').get().n, rows.snaps);
});

test('THE DEFECT, REST door: handleRest issues the same EUR invoice with the same payment part', () => {
  const w = world();
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const id = draft(w, 'r1');
  const rest = handleRest('issue_invoice', { workspaceId: w.workspaceId, invoiceId: id, idempotencyKey: 'r1-issue' }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  const p = payloadOf(rest.body);
  assert.equal(p[3], PLAIN_IBAN);
  assert.equal(p[19], 'EUR');
  assert.equal(p[27], 'SCOR');
});

test('a CHF invoice keeps the profile QR-IBAN and its QRR: the fallback only runs when the profile cannot carry the bill', () => {
  const w = world();
  bankAccount(w, { name: 'CHF Konto', iban: OTHER_IBAN, currency: 'CHF', key: 'b-chf' });
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const issued = ok(w.call('issue_invoice', { invoiceId: draft(w, 'c1', 'CHF'), idempotencyKey: 'c1-issue' }), 'chf issue');
  const p = payloadOf(issued);
  assert.equal(p[3], QR_IBAN);
  assert.equal(p[27], 'QRR');
});

test('a plain-IBAN profile keeps carrying its EUR bills: no bill that worked before D250 changes account', () => {
  const w = world({ profileIban: OTHER_IBAN });
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const id = draft(w, 'p1');
  const p = payloadOf(ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'p1-issue' }), 'issue'));
  assert.equal(p[3], OTHER_IBAN);
  assert.equal(p[27], 'SCOR');
  assert.equal(snapOf(w, id).bank.source, 'workspace');
});

test('the mapping still wins over the fallback: an explicit choice is never second-guessed', () => {
  const w = world();
  bankAccount(w, { name: 'EUR Konto A', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const archivedLater = bankAccount(w, { name: 'EUR Konto B', iban: OTHER_IBAN, currency: 'EUR', key: 'b-eur-2' });
  ok(w.call('settings_set', { key: 'invoices.bank_account_by_currency', value: `EUR=${archivedLater}`, reason: 'EUR auf Konto B', idempotencyKey: 'map' }), 'map');
  const p = payloadOf(ok(w.call('issue_invoice', { invoiceId: draft(w, 'm1'), idempotencyKey: 'm1-issue' }), 'issue'));
  assert.equal(p[3], OTHER_IBAN);
});

test('`off` is the behaviour before D250: the QR-IBAN profile refuses the EUR invoice and consumes no number', () => {
  const w = world();
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  ok(w.call('settings_set', { key: 'invoices.currency_account_fallback', value: 'off', reason: 'nur Firmenprofil', idempotencyKey: 'off' }), 'off');
  const id = draft(w, 'o1');
  const refused = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'o1-issue' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'qr_iban_chf_only');
  assert.equal(w.deps.store.db.prepare('SELECT status, number FROM document WHERE id = ?').get(id).status, 'draft');
  assert.equal(w.call('settings_set', { key: 'invoices.currency_account_fallback', value: 'sometimes', reason: 'x', idempotencyKey: 'bad' }).ok, false);
});

test('no single carrier: none, two, a QR-IBAN EUR account or an archived one each keep the refusal, whose remedy names the way out', () => {
  // None.
  const none = world({ key: 'n' });
  const r0 = none.call('issue_invoice', { invoiceId: draft(none, 'n1'), idempotencyKey: 'n1-issue' });
  assert.equal(r0.error, 'qr_iban_chf_only');
  assert.match(r0.remedy, /EUR/);
  assert.match(r0.remedy, /invoices\.bank_account_by_currency/);
  // Two: never guessed between.
  const two = world({ key: 't' });
  bankAccount(two, { name: 'EUR A', iban: PLAIN_IBAN, currency: 'EUR', key: 'a' });
  bankAccount(two, { name: 'EUR B', iban: OTHER_IBAN, currency: 'EUR', key: 'b' });
  assert.equal(two.call('issue_invoice', { invoiceId: draft(two, 't1'), idempotencyKey: 't1-issue' }).error, 'qr_iban_chf_only');
  // An archived EUR account is not a carrier.
  const arch = world({ key: 'a' });
  const gone = bankAccount(arch, { name: 'EUR alt', iban: PLAIN_IBAN, currency: 'EUR', key: 'old' });
  ok(arch.call('archive_bank_account', { bankAccountId: gone, idempotencyKey: 'arch' }), 'archive');
  assert.equal(arch.call('issue_invoice', { invoiceId: draft(arch, 'a1'), idempotencyKey: 'a1-issue' }).error, 'qr_iban_chf_only');
  // A CHF account is not a EUR carrier (the account's currency is the invoice's, or it is not used).
  const chf = world({ key: 'c' });
  bankAccount(chf, { name: 'CHF Konto', iban: PLAIN_IBAN, currency: 'CHF', key: 'chf' });
  assert.equal(chf.call('issue_invoice', { invoiceId: draft(chf, 'c1'), idempotencyKey: 'c1-issue' }).error, 'qr_iban_chf_only');
  // A EUR account that holds a QR-IBAN cannot carry a EUR bill from the cutover either.
  const qr = world({ key: 'q', profileIban: OTHER_IBAN });
  ok(qr.call('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: QR_IBAN }), 'qr profile');
  ok(qr.call('create_bank_account', { name: 'EUR QR', iban: QR_IBAN, currency: 'EUR', ledgerAccountId: qr.accId('1020'), idempotencyKey: 'qr-eur' }), 'qr eur account');
  assert.equal(qr.call('issue_invoice', { invoiceId: draft(qr, 'q1'), idempotencyKey: 'q1-issue' }).error, 'qr_iban_chf_only');
});

test('a QR-IBAN EUR account is never a carrier: beside one plain EUR account, the plain one carries the bill', () => {
  const w = world({ key: 'mix' });
  // A EUR bank account holding a QR-IBAN (flagged by the IID) beside one holding a plain IBAN.
  ok(w.call('create_bank_account', { name: 'EUR QR', iban: QR_IBAN, currency: 'EUR', ledgerAccountId: w.accId('1020'), idempotencyKey: 'qr-eur' }), 'qr eur');
  const plain = bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const id = draft(w, 'mx1');
  const p = payloadOf(ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'mx1-issue' }), 'issue'));
  assert.equal(p[3], PLAIN_IBAN, 'the QR-IBAN account does not count, so the plain one is the only carrier');
  assert.equal(p[27], 'SCOR');
  assert.equal(snapOf(w, id).bank.bankAccountId, plain);
});

test('only the cutover case moves: a book with NO profile IBAN keeps its needs_qr_iban, CHF and EUR alike', () => {
  const w = world({ key: 'noiban' });
  w.deps.store.db.prepare('UPDATE workspace SET creditor_iban = NULL WHERE id = ?').run(w.workspaceId);
  bankAccount(w, { name: 'CHF Konto', iban: OTHER_IBAN, currency: 'CHF', key: 'b-chf' });
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  assert.equal(w.call('issue_invoice', { invoiceId: draft(w, 'x1', 'CHF'), idempotencyKey: 'x1-issue' }).error, 'needs_qr_iban');
  assert.equal(w.call('issue_invoice', { invoiceId: draft(w, 'x2'), idempotencyKey: 'x2-issue' }).error, 'needs_qr_iban');
});

test('dunning `current`: a EUR reminder of an invoice issued without a payment part names the EUR account under `use`, none under `off`', () => {
  const w = world({ key: 'dun' });
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  // Issued without a payment part: `allow` with the fallback off, so the QR-IBAN profile could not carry it.
  ok(w.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'ohne Zahlteil', idempotencyKey: 'allow' }), 'allow');
  ok(w.call('settings_set', { key: 'invoices.currency_account_fallback', value: 'off', reason: 'vorher', idempotencyKey: 'off' }), 'off');
  const id = draft(w, 'd1', 'EUR', { dueDate: '2026-10-01' });
  const issued = ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'd1-issue' }), 'issue');
  assert.equal(issued.qr.available, false);
  ok(w.call('settings_set', { key: 'dunning.frozen_null_account', value: 'current', reason: 'heutiges Konto', idempotencyKey: 'current' }), 'current');
  const run = ok(w.call('propose_dunning_run', { idempotencyKey: 'd-run' }), 'propose');
  ok(w.call('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'd-issue' }), 'issue run');
  const part = () => ok(w.call('get_dunning_pdf', { runId: run.runId, debtorId: w.contactId }), 'letter').pdf.qrParts.find((p) => p.documentId === id);
  const off = part();
  assert.equal(off.hasQr, false, `off: the QR-IBAN profile carries no EUR reminder: ${JSON.stringify(off)}`);
  ok(w.call('settings_set', { key: 'invoices.currency_account_fallback', value: 'use', reason: 'EUR-Konto', idempotencyKey: 'use' }), 'use');
  const on = part();
  assert.equal(on.hasQr, true, JSON.stringify(on));
  assert.equal(on.iban, PLAIN_IBAN, 'the reminder names the EUR account');
  assert.equal(on.accountSource, 'current');
});

test('§H-TENANT: another workspace\'s EUR account is never named on this workspace\'s bill', () => {
  // Two workspaces on ONE store: B holds a EUR account, A holds none.
  const a = world({ key: 'ws-a' });
  const { workspaceId: bId, accId: bAcc } = mintWorkspace(a.deps, 'Andere Werkstatt AG', 'ws-b');
  ok(getAction('create_bank_account').run(a.deps, { workspaceId: bId, name: 'EUR B', iban: PLAIN_IBAN, currency: 'EUR', ledgerAccountId: bAcc('1020'), idempotencyKey: 'b-eur' }), 'b account');
  const r = a.call('issue_invoice', { invoiceId: draft(a, 'h1'), idempotencyKey: 'h1-issue' });
  assert.equal(r.error, 'qr_iban_chf_only', 'A has no EUR account of its own, so it gets none');
});

test('before the cutover the profile QR-IBAN still carries a EUR bill (v2.3), so nothing moves', () => {
  const w = world({ at: '2026-11-13T09:00:00.000Z' });
  bankAccount(w, { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', key: 'b-eur' });
  const p = payloadOf(ok(w.call('issue_invoice', { invoiceId: draft(w, 'v1'), idempotencyKey: 'v1-issue' }), 'issue'));
  assert.equal(p[3], QR_IBAN);
  assert.equal(p[27], 'QRR');
});

test('the pure rule the Studio shares: ibanCarryProblem and currencyAccountFor', () => {
  assert.equal(ibanCarryProblem(QR_IBAN, 'EUR', '2026-11-14'), 'qr_iban_chf_only');
  assert.equal(ibanCarryProblem(QR_IBAN, 'EUR', '2026-11-13'), null);
  assert.equal(ibanCarryProblem(QR_IBAN, 'CHF', '2026-11-20'), null);
  assert.equal(ibanCarryProblem(PLAIN_IBAN, 'EUR', '2026-11-20'), null);
  assert.equal(ibanCarryProblem(PLAIN_IBAN, 'EUR', '2026-11-20', true), 'qr_iban_chf_only', 'the row flag counts');
  assert.equal(ibanCarryProblem(PLAIN_IBAN, 'USD', '2026-11-20'), 'unsupported_currency');
  assert.equal(ibanCarryProblem('DE89370400440532013000', 'EUR', '2026-11-20'), 'not_ch_li_iban');
  assert.equal(ibanCarryProblem(null, 'CHF', '2026-11-20'), 'no_iban');
  // No profile IBAN is a setup gap, never answered by another account.
  assert.equal(currencyAccountFor({ profileIban: null, currency: 'EUR', issueDate: '2026-11-20', accounts: [{ id: 'ba_1', iban: PLAIN_IBAN, currency: 'EUR', archived: false }], fallback: 'use' }), null);
  const accounts = [{ id: 'ba_1', iban: PLAIN_IBAN, currency: 'EUR', archived: false }];
  assert.deepEqual(currencyAccountFor({ profileIban: QR_IBAN, currency: 'EUR', issueDate: '2026-11-20', accounts, fallback: 'use' }), { bankAccountId: 'ba_1', iban: PLAIN_IBAN });
  assert.equal(currencyAccountFor({ profileIban: QR_IBAN, currency: 'EUR', issueDate: '2026-11-20', accounts, fallback: 'off' }), null);
  assert.equal(currencyAccountFor({ profileIban: OTHER_IBAN, currency: 'EUR', issueDate: '2026-11-20', accounts, fallback: 'use' }), null);
  // A QR-IBAN EUR account is no carrier from the cutover (by the IID test and by the row flag), so the plain one is.
  const mixed = [
    { id: 'ba_qr', iban: QR_IBAN, currency: 'EUR', archived: false },
    { id: 'ba_flag', iban: OTHER_IBAN, currency: 'EUR', archived: false, isQrIban: true },
    { id: 'ba_1', iban: PLAIN_IBAN, currency: 'EUR', archived: false },
  ];
  assert.deepEqual(currencyAccountFor({ profileIban: QR_IBAN, currency: 'EUR', issueDate: '2026-11-20', accounts: mixed, fallback: 'use' }), { bankAccountId: 'ba_1', iban: PLAIN_IBAN });
  // A German IBAN account cannot be the creditor account of a Swiss payment part.
  assert.equal(currencyAccountFor({ profileIban: QR_IBAN, currency: 'EUR', issueDate: '2026-11-20', accounts: [{ id: 'ba_2', iban: 'DE89370400440532013000', currency: 'EUR', archived: false }], fallback: 'use' }), null);
});
