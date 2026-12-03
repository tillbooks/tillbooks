// @ts-nocheck
// D251 (as revised by the owner, 26.11.2026): THE ACCOUNT A REMINDER ASKS FOR, AND THE MODE IT WAS ISSUED UNDER,
// ARE FROZEN ON THE RUN'S ITEM AT ISSUE; EVERY LATER READ AND SEND FOLLOWS THEM.
//
// The rebuild after three consecutive critic FAILs (CLAUDE.md: three FAILs mean the design is wrong). The three
// critics' reproductions are each a test here:
//  - Round 1: a reminder of an invoice issued before S1a (`legacy_live`, no `document_snapshot`) recomputed its D250
//    account on every read, so `create`/`update`/`archive_bank_account` or a settings change made the reprint a
//    different letter from the one mailed. Under `dunning.legacy_reminder_account = freeze` it is byte-stable.
//  - Round 2: a masked environment copy (`pseudonymize`, `structure_synthetic`) kept the real IBAN the item froze.
//    The IBAN sits in the QR graphic only, so the check reads `qrParts` and the JSON, not the PDF text bytes.
//  - Round 3: one letter with two items printed two masked company IBANs; a mode switched after issue moved an
//    issued run; a relay that throws left no trace of the account the letter carried. Now the company pseudonym is
//    keyed on the letter, the mode is stored with the item, and ONE "attempted" audit row (no IBAN) rides the
//    transaction that commits `dispatching`.
// Plus decision 1 (the mapping, then the one account, then the refusal), decision 3 under both values, a run issued
// before this change (NULL column: develop's path, byte for byte), idempotency and replay, §H-TENANT, the REST twin
// through `handleRest`, the audit chain after masking, the settings copy and the approval cards.
//
// The byte identity of the `legacy_live` invoice PDF (its live renderer was removed as dead code) and of a pre-change
// reminder letter is pinned against GOLDEN sha256 hashes captured on `origin/develop` (e4b82a199, 26.11.2026) for the
// same deterministic fixtures, before a line of the paths changed.
//
// A pre-S1a invoice is made the way the database would hold one: issued, then its snapshot row removed with the
// immutability triggers suspended for that one statement (the precedent in `test/sales/issued-artifacts.test.mjs`).
//
// SYNTHETIC BY CONSTRUCTION: "Muster Werkstatt GmbH", "Beispiel Handel GmbH" and "Andere Werkstatt AG" are invented;
// the IBANs are the SIX sample QR-IBAN, the SIX sample plain IBAN and one other structurally valid synthetic CH IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { buildQrBillPayload, FrozenPaymentPartError } from '../../dist/core/sales/index.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { CONSEQUENCE_ENTRY_FOR_ACTION } from '../../dist/core/agent/dialMap.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { refreezeUnsentWithoutFee } from '../../dist/core/dunning/run.js';
// A namespace import: the re-issue helper is looked up at call time, so this file still loads on a build without it.
import * as dunningPdf from '../../dist/core/dunning/pdf.js';
import { mintWorkspace } from '../api/support.mjs';
import { rasterizePdfOps, decode } from '../fixtures/qr-decode.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const OTHER_IBAN = 'CH9300762011623852957'; // a synthetic plain CH IBAN
/** Every IBAN this world ever holds: none may survive a masked copy. */
const REAL_IBANS = /CH4431999123000889012|CH5800791123000889012|CH9300762011623852957/;
const AFTER_CUTOVER = '2026-11-20T09:00:00.000Z';
const BEFORE_CUTOVER = '2026-11-10T09:00:00.000Z';
const RUN_DAY = '2026-11-25T09:00:00.000Z';

/** sha256 of the bytes `origin/develop` served for these fixtures (the header says how). */
const GOLDEN = {
  /** `get_document include:['pdf']` of a EUR legacy invoice under `invoices.currency_account_fallback = off`. */
  legacyPdfOff: '95bccd4383b40b91e682c07a6fd2b83298332a3f059fd1e0a62885e91fcba919',
  /** The same for a CHF legacy invoice on the profile QR-IBAN. */
  legacyPdfChf: '4f1baaf0aff02b70c9437903af4250ef1b77ff3cdd7ad6e0e4b219c568a9ebec',
  /** `get_dunning_pdf` of the `preChangeLegacy` fixture's run (a EUR legacy invoice, one EUR account). */
  preChangeLegacyLetter: '84447282ad3c676ee516269ba20ed18ce5cce2ee0287b8d5087d4e61ffed3475',
  /** `get_dunning_pdf` of the `preChangeCutover` fixture's run (a frozen QRR EUR invoice, run after the cutover). */
  preChangeCutoverLetter: '4b80d004a78ec15279bc40ce430fe9c123e44f5091cf186575cfcbed6424cbf9',
  /**
   * `get_dunning_pdf` after the `reissueChf` fixture (the critic's reproduction: a CHF legacy invoice on the profile
   * QR-IBAN, fee booked, the profile IBAN changed, the fee reversed under `dunning.refreeze = re-issue`), captured on
   * `origin/develop` (7eb9d017e, 26.11.2026). The same bytes for the key `reissue-chf` and for `reissue-null` (its
   * column set NULL after issue).
   */
  reissueChfLetter: '04c0064dd611795869958f67507cd37fe2e590839c214dadf3305176ffdc6480',
};
const sha256 = (base64) => createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/** An EXISTING book (the shared U3 pin: `allow`, `current`) on a clock the test moves, a QR-IBAN profile, a customer in Germany. */
function world({ at = AFTER_CUTOVER, key = 'ws', name = 'Muster Werkstatt GmbH', store } = {}) {
  let now = at;
  const clock = { now: () => now };
  const s = store ?? new SqliteStore({ clock });
  const deps = { store: s, clock, ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (action, input) => getAction(action).run(deps, { workspaceId, ...input });
  ok(call('vat_seed_defaults', {}), 'vat');
  ok(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    call('set_creditor_profile', {
      creditorName: name,
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'creditor',
  );
  const c = ok(
    call('create_contact', {
      partyRole: 'customer',
      name: 'Beispiel Handel GmbH',
      address: { street: 'Hauptstrasse', houseNo: '7', zip: '10115', city: 'Berlin', country: 'DE' },
      email: 'buchhaltung@beispiel-handel.example',
      idempotencyKey: `${key}-contact`,
    }),
    'contact',
  );
  const w = { deps, store: s, workspaceId, accId, call, contactId: c.contact.id, setNow: (iso) => (now = iso) };
  fxRate(w);
  return w;
}

function fxRate(w) {
  const day = w.deps.clock.now().slice(0, 10);
  ok(w.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: day, source: 'manual', method: 'daily', idempotencyKey: `fx-${day}` }), 'fx');
}

const at = (w, iso) => {
  w.setNow(iso);
  fxRate(w);
};

function bankAccount(w, { name, iban, currency = 'EUR', key }) {
  return ok(w.call('create_bank_account', { name, iban, currency, ledgerAccountId: w.accId('1020'), idempotencyKey: key }), key).bankAccountId;
}

function setting(w, key, value, idem) {
  ok(w.call('settings_set', { key, value, reason: 'Test', idempotencyKey: idem }), `${key}=${value}`);
}

function dropSnapshot(w, documentId) {
  const db = w.store.db;
  const saved = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document_snapshot'").all();
  for (const t of saved) db.exec(`DROP TRIGGER "${t.name}"`);
  try {
    db.prepare('DELETE FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').run(w.workspaceId, documentId);
  } finally {
    for (const t of saved) db.exec(t.sql);
  }
}

/** An issued invoice (frozen by S1a, with a payment part when the profile carries it). */
function invoice(w, key, currency = 'EUR') {
  const id = ok(
    w.call('create_document', {
      type: 'invoice',
      contactId: w.contactId,
      currency,
      dueDate: '2026-10-01',
      lines: [{ description: 'Restauration Kommode', unitPriceMinor: 120000, taxCode: 'UST81' }],
      idempotencyKey: `${key}-doc`,
    }),
    'create_document',
  ).document.id;
  ok(w.call('issue_invoice', { invoiceId: id, idempotencyKey: `${key}-issue` }), 'issue');
  return id;
}

/** An invoice issued before S1a: issued, then its snapshot removed. */
function legacyInvoice(w, key, currency = 'EUR') {
  const id = invoice(w, key, currency);
  dropSnapshot(w, id);
  assert.equal(ok(w.call('get_document', { documentId: id }), 'get_document').legacyLive, true);
  return id;
}

/** A frozen EUR invoice issued on the QR-IBAN before the cutover (a v2.3 QRR bill), the clock then moved past it. */
function frozenEurBeforeCutover(key) {
  const w = world({ key, at: BEFORE_CUTOVER });
  const id = invoice(w, `${key}-inv`);
  const qr = qrOf(w, id);
  assert.equal(qr.referenceType, 'QRR', 'issued before the cutover on the QR-IBAN: a v2.3 QRR bill');
  assert.equal(qr.swissQrPayload.split('\r\n')[3], QR_IBAN);
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: `${key}-a` });
  at(w, AFTER_CUTOVER);
  return { w, id, qr, a };
}

/** Propose and issue a reminder run on the current clock. */
function issueRun(w, key) {
  const run = ok(w.call('propose_dunning_run', { idempotencyKey: `${key}-run` }), 'propose');
  const issued = ok(w.call('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: `${key}-issue-run` }), 'issue run');
  return { runId: run.runId, issued, key: `${key}-issue-run` };
}

const letter = (w, runId) => ok(w.call('get_dunning_pdf', { runId, debtorId: w.contactId }), 'letter').pdf;
const part = (w, runId, id) => letter(w, runId).qrParts.find((p) => p.documentId === id);
const hasColumn = (w) => w.store.db.prepare("SELECT 1 FROM pragma_table_info('dunning_item') WHERE name = 'reminder_account'").get() !== undefined;
const heldRaw = (w, runId, id) =>
  w.store.db.prepare('SELECT reminder_account FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, id)
    .reminder_account;
const held = (w, runId, id) => {
  const raw = heldRaw(w, runId, id);
  return raw === null || raw === undefined ? null : JSON.parse(raw);
};
const itemId = (w, runId, id) => w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, id).id;
const qrOf = (w, id) => w.call('get_document', { documentId: id, include: ['qr'] }).qr;
const pdfOf = (w, id) => w.call('get_document', { documentId: id, include: ['pdf'] }).pdf;
const idOf = (w, name) => w.store.db.prepare('SELECT id FROM bank_account WHERE workspace_id = ? AND name = ?').get(w.workspaceId, name).id;
const attempted = (w) =>
  w.store.db
    .prepare("SELECT entity_kind, entity_id, action FROM audit_log WHERE workspace_id = ? AND action LIKE 'reminder_account_attempted:%' ORDER BY rowid")
    .all(w.workspaceId);
const counts = (w) =>
  Object.fromEntries(
    ['audit_log', 'journal_entry', 'dunning_item', 'document_snapshot', 'workspace_setting_change', 'dispatches'].map((t) => [
      t,
      w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(w.workspaceId).n,
    ]),
  );

/** Send the run once with `relay`; a relay that throws surfaces as a throw or as a refusal, either is accepted. */
function sendWith(w, runId, key, relay) {
  w.deps.emailRelay = relay;
  try {
    return w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: key });
  } catch (e) {
    return { thrown: e };
  }
}

/** The copy's own wrapper suspends every RAISE(ABORT) guard while it masks (landscape/copy.ts). */
function sanitize(db, level, workspaceId) {
  const saved = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all();
  for (const t of saved) db.exec(`DROP TRIGGER "${t.name}"`);
  try {
    return applySanitization(db, { level, workspaceIds: [workspaceId] });
  } finally {
    for (const t of saved) db.exec(t.sql);
  }
}

/** Every content stream of a PDF, in page order (the dunning letter: page 1 the letter, then one per invoice). */
function contentStreams(base64) {
  const bytes = Buffer.from(base64, 'base64').toString('latin1');
  const out = [];
  let from = 0;
  for (;;) {
    const start = bytes.indexOf('stream\n', from);
    if (start < 0) break;
    const end = bytes.indexOf('\nendstream', start);
    out.push(bytes.slice(start + 'stream\n'.length, end));
    from = end + '\nendstream'.length;
  }
  return out;
}

/**
 * Decode the Swiss QR Code drawn on one page with an independent decoder (`jsqr`), or null when the page draws none.
 * The fragment describes itself: its first rectangle is the white ground, its module-space `cm` the module size.
 */
function decodePage(content) {
  const background = /1 1 1 rg (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+) re f/.exec(content);
  const moduleSpace = /([\d.]+) 0 0 -([\d.]+) (-?[\d.]+) (-?[\d.]+) cm/.exec(content);
  if (background === null || moduleSpace === null) return null;
  const [, x, y, size] = background;
  const read = decode(rasterizePdfOps(content, { xPt: Number(x), yPt: Number(y), sizePt: Number(size), moduleSizePt: Number(moduleSpace[1]) }));
  if (read === null || read === undefined) return null;
  return read.text;
}

/** The creditor IBAN (element 4 of the Swiss Payments Code) of each payment-part page of a letter. */
const decodedIbans = (base64) =>
  contentStreams(base64)
    .slice(1)
    .map(decodePage)
    .map((payload) => (payload === null ? null : payload.split(/\r?\n/)[3]));

// --- Decision 1: the legacy invoice itself (D250's account on the `legacy_live` path) ------------------------------

test('decision 1, the defect: after the cutover a EUR legacy invoice names the one EUR account with SCOR (MCP and REST twin), its PDF from the same build', () => {
  const w = world({ key: 'd1' });
  const id = legacyInvoice(w, 'd1');
  assert.equal(qrOf(w, id).error, 'qr_iban_chf_only', 'control: no EUR account yet, the QR-IBAN cannot carry EUR');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const qr = qrOf(w, id);
  assert.equal(qr.ok, undefined, JSON.stringify(qr));
  const p = qr.swissQrPayload.split('\r\n');
  assert.equal(p[3], PLAIN_IBAN, 'the creditor account is the EUR account, never the QR-IBAN');
  assert.equal(p[19], 'EUR');
  assert.equal(p[27], 'SCOR', 'IG v2.4: a EUR bill pairs an IBAN with SCOR');
  const rest = handleRest('get_document', { workspaceId: w.workspaceId, documentId: id, include: ['qr'] }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.qr.swissQrPayload, qr.swissQrPayload, 'the REST twin serves the same payment part');
  const pdf = pdfOf(w, id);
  assert.equal(pdf.hasQrBill, true);
  assert.equal(pdf.legacyLive, true, 'still "Stand heute"');
  const text = Buffer.from(pdf.base64, 'base64').toString('latin1');
  assert.ok(text.includes(PLAIN_IBAN), 'the PDF carries the payload of the same build, naming the EUR account');
  assert.ok(!text.includes(QR_IBAN), 'and never the QR-IBAN');
  assert.equal(pdfOf(w, id).base64, pdf.base64, 'a second read is the same bytes');
});

test('decision 1: a legacy invoice dated before the cutover keeps its QR-IBAN bill; a CHF one is unchanged, the PDF develop\'s byte for byte', () => {
  const pre = world({ key: 'd1-pre', at: BEFORE_CUTOVER });
  const id = legacyInvoice(pre, 'p1');
  bankAccount(pre, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  at(pre, AFTER_CUTOVER);
  assert.equal(qrOf(pre, id).swissQrPayload.split('\r\n')[3], QR_IBAN, 'dated by its own issue date: the bill that was sent');

  const chf = world({ key: 'd1-chf' });
  const c = legacyInvoice(chf, 'c1', 'CHF');
  bankAccount(chf, { name: 'CHF', iban: OTHER_IBAN, currency: 'CHF', key: 'c' });
  bankAccount(chf, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const q = qrOf(chf, c).swissQrPayload.split('\r\n');
  assert.equal(q[3], QR_IBAN);
  assert.equal(q[27], 'QRR');
  assert.equal(sha256(pdfOf(chf, c).base64), GOLDEN.legacyPdfChf, 'byte for byte the PDF develop served');
});

test('decision 1: `invoices.currency_account_fallback = off` keeps today\'s behaviour, the PDF develop\'s byte for byte', () => {
  const w = world({ key: 'd1-off' });
  const id = legacyInvoice(w, 'o1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  setting(w, 'invoices.currency_account_fallback', 'off', 'off');
  assert.equal(qrOf(w, id).error, 'qr_iban_chf_only');
  const pdf = pdfOf(w, id);
  assert.equal(pdf.hasQrBill, false);
  assert.equal(sha256(pdf.base64), GOLDEN.legacyPdfOff, 'byte for byte the PDF develop served');
  // And its reminder under `off`: the profile QR-IBAN, frozen as the reason it cannot carry EUR.
  at(w, RUN_DAY);
  const { runId } = issueRun(w, 'o');
  const r = part(w, runId, id);
  assert.equal(r.hasQr, false);
  assert.equal(r.reason, 'qr_iban_chf_only');
  assert.deepEqual(held(w, runId, id), { v: 1, rule: 'legacy', mode: 'freeze', none: 'qr_iban_chf_only' });
});

test('decision 1: the mapped account first, then the one account, then the refusal (never a fall through), on the invoice and on its frozen reminder', () => {
  // Two EUR accounts, no mapping: never guessed between.
  const w = world({ key: 'd1-map' });
  const id = legacyInvoice(w, 'm1');
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const b = bankAccount(w, { name: 'EUR B', iban: OTHER_IBAN, key: 'b' });
  assert.equal(qrOf(w, id).error, 'qr_iban_chf_only', 'two accounts, no mapping: no guess');
  const r0 = issueRun(w, 'm0');
  assert.deepEqual(held(w, r0.runId, id), { v: 1, rule: 'legacy', mode: 'freeze', none: 'qr_iban_chf_only' }, 'the reminder freezes the same refusal');

  // The mapping names B: B wins on the invoice and on a new reminder run.
  setting(w, 'invoices.bank_account_by_currency', `EUR=${b}`, 'map');
  assert.equal(qrOf(w, id).swissQrPayload.split('\r\n')[3], OTHER_IBAN, 'the mapped account');
  at(w, '2026-12-20T09:00:00.000Z'); // the next level: the escalation interval has passed
  const r1 = issueRun(w, 'm1');
  assert.equal(part(w, r1.runId, id).iban, OTHER_IBAN);
  assert.equal(held(w, r1.runId, id).from, 'mapping');
  assert.equal(held(w, r1.runId, id).bankAccountId, b);

  // One account and no mapping: that account.
  const v = world({ key: 'd1-one' });
  const one = legacyInvoice(v, 'o1');
  const only = bankAccount(v, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  assert.equal(qrOf(v, one).swissQrPayload.split('\r\n')[3], PLAIN_IBAN);
  // Map a second account, then archive it: A is still the one active EUR account, and it is NOT used.
  const gone = bankAccount(v, { name: 'EUR B', iban: OTHER_IBAN, key: 'b' });
  setting(v, 'invoices.bank_account_by_currency', `EUR=${gone}`, 'map');
  ok(v.call('archive_bank_account', { bankAccountId: gone, idempotencyKey: 'b-archive' }), 'archive B');
  const refusedQr = qrOf(v, one);
  assert.equal(refusedQr.error, 'bank_account_not_found', 'the mapped account fails: its own preflight code');
  assert.equal(refusedQr.reason, 'archived');
  assert.equal(pdfOf(v, one).qrUnavailable.code, 'bank_account_not_found');
  const rv = issueRun(v, 'o');
  const p = part(v, rv.runId, one);
  assert.equal(p.hasQr, false);
  assert.equal(p.reason, 'bank_account_not_found');
  assert.deepEqual(held(v, rv.runId, one), { v: 1, rule: 'legacy', mode: 'freeze', none: 'bank_account_not_found' }, 'the refusal is frozen');
  assert.ok(a && only);
});

// --- Round 1: the reproduction, `freeze` (default) ------------------------------------------------------------------

test('round 1: the legacy reminder names A at issue and keeps naming A, byte for byte, through create, update and archive of bank accounts and every settings flip; the send mails those bytes; the REST twin serves them', () => {
  const w = world({ key: 'r1' });
  const id = legacyInvoice(w, 'r1');
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  at(w, RUN_DAY);
  const { runId } = issueRun(w, 'r');
  const first = letter(w, runId);
  const p = first.qrParts.find((x) => x.documentId === id);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, PLAIN_IBAN);
  assert.match(p.reference, /^RF/);
  assert.equal(p.accountSource, 'legacy_live');
  assert.equal(p.accountFrozenAtIssue, true);
  assert.equal(p.accountMode, 'freeze');
  const frozen = held(w, runId, id);
  assert.deepEqual(frozen, { v: 1, rule: 'legacy', mode: 'freeze', iban: PLAIN_IBAN, bankAccountId: a, from: 'currency_account', referenceType: 'SCOR', reference: p.reference });

  const same = (what) => {
    const now = letter(w, runId);
    assert.equal(now.base64, first.base64, `${what}: the reprint is the letter that was issued, byte for byte`);
    assert.deepEqual(now.qrParts, first.qrParts, `${what}: and its parts`);
  };
  ok(w.call('update_bank_account', { bankAccountId: a, iban: OTHER_IBAN, idempotencyKey: 'a-iban' }), 'update A');
  same('update_bank_account');
  const b = bankAccount(w, { name: 'EUR B', iban: PLAIN_IBAN, key: 'b' });
  same('create_bank_account');
  ok(w.call('archive_bank_account', { bankAccountId: a, idempotencyKey: 'a-archive' }), 'archive A');
  same('archive_bank_account');
  ok(w.call('unarchive_bank_account', { bankAccountId: a, idempotencyKey: 'a-unarchive' }), 'unarchive A');
  same('unarchive_bank_account');
  setting(w, 'invoices.currency_account_fallback', 'off', 's-off');
  same('invoices.currency_account_fallback = off');
  setting(w, 'invoices.bank_account_by_currency', `EUR=${b}`, 's-map');
  same('invoices.bank_account_by_currency');
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 's-profile');
  same('dunning.legacy_reminder_account = profile_only');
  setting(w, 'dunning.reminder_account_after_cutover', 'frozen', 's-frozen');
  same('dunning.reminder_account_after_cutover = frozen');
  ok(w.call('settings_reset', { key: 'dunning.legacy_reminder_account', reason: 'Test', idempotencyKey: 's-reset' }), 'reset');
  same('settings_reset');
  ok(w.call('set_creditor_profile', { qrIban: 'CH4431999123000889012' }), 'profile again');
  same('set_creditor_profile');

  let mailed = null;
  const sent = sendWith(w, runId, 'r-send', { send: (m) => ((mailed = m.pdfBase64), { ok: true, messageId: 'm-r' }) });
  ok(sent, 'send');
  assert.equal(mailed, first.base64, 'the mailed letter is the issued one');
  assert.deepEqual(held(w, runId, id), frozen, 'the frozen value is never rewritten');
  const rest = handleRest('get_dunning_pdf', { workspaceId: w.workspaceId, runId, debtorId: w.contactId }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.pdf.base64, first.base64, 'the REST twin serves the issued letter');
});

test('freeze: a CHF legacy reminder freezes the profile QR-IBAN with its QRR, as it always printed', () => {
  const w = world({ key: 'chf' });
  const id = legacyInvoice(w, 'c1', 'CHF');
  bankAccount(w, { name: 'CHF', iban: OTHER_IBAN, currency: 'CHF', key: 'c' });
  const { runId } = issueRun(w, 'c');
  const p = part(w, runId, id);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, QR_IBAN);
  assert.match(p.reference, /^\d{27}$/);
  assert.deepEqual(
    { from: held(w, runId, id).from, referenceType: held(w, runId, id).referenceType, bankAccountId: held(w, runId, id).bankAccountId },
    { from: 'workspace', referenceType: 'QRR', bankAccountId: null },
  );
});

// --- Decision 2, `profile_only`, and the mode locked at issue -------------------------------------------------------

test('profile_only: the behaviour before D251 (the party snapshot IBAN only), the mode stored with the item', () => {
  const w = world({ key: 'prof' });
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 's-prof');
  const eur = legacyInvoice(w, 'p1');
  const chf = legacyInvoice(w, 'p2', 'CHF');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const { runId } = issueRun(w, 'p');
  const e = part(w, runId, eur);
  assert.equal(e.hasQr, false, 'the QR-IBAN cannot carry the EUR reminder, and nothing else is tried');
  assert.equal(e.reason, 'qr_iban_chf_only');
  assert.equal(e.accountSource, 'legacy_live');
  assert.equal(e.accountFrozenAtIssue, false);
  assert.equal(e.accountMode, 'profile_only');
  assert.equal(part(w, runId, chf).iban, QR_IBAN);
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'legacy', mode: 'profile_only' });
});

test('round 3: a mode switched after issue leaves the issued run unchanged; only runs issued afterwards follow it (decisions 2 and 3)', () => {
  // Decision 2: issued under profile_only, then freeze is the setting.
  const w = world({ key: 'lock2' });
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 's1');
  const id = legacyInvoice(w, 'l1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const r1 = issueRun(w, 'l1');
  const before = letter(w, r1.runId);
  assert.equal(before.qrParts[0].hasQr, false);
  setting(w, 'dunning.legacy_reminder_account', 'freeze', 's2');
  assert.equal(letter(w, r1.runId).base64, before.base64, 'the run issued under profile_only stays profile_only');
  assert.equal(part(w, r1.runId, id).accountMode, 'profile_only');
  // A run issued afterwards follows the new value (the next escalation level).
  at(w, '2026-12-20T09:00:00.000Z');
  const r2 = issueRun(w, 'l2');
  const after = part(w, r2.runId, id);
  assert.equal(after.accountMode, 'freeze');
  assert.equal(after.iban, PLAIN_IBAN);
  // And back: freeze's run keeps its account after profile_only is set again.
  const frozenLetter = letter(w, r2.runId).base64;
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 's3');
  assert.equal(letter(w, r2.runId).base64, frozenLetter, 'the run issued under freeze stays frozen');

  // Decision 3: issued under frozen, then currency_account is the setting.
  const { w: v, id: inv } = frozenEurBeforeCutover('lock3');
  setting(v, 'dunning.reminder_account_after_cutover', 'frozen', 's1');
  const f1 = issueRun(v, 'f1');
  const fBefore = letter(v, f1.runId);
  assert.equal(fBefore.qrParts[0].hasQr, false);
  assert.deepEqual(held(v, f1.runId, inv), { v: 1, rule: 'cutover', mode: 'frozen' });
  setting(v, 'dunning.reminder_account_after_cutover', 'currency_account', 's2');
  assert.equal(letter(v, f1.runId).base64, fBefore.base64, 'the run issued under frozen keeps no payment part');
  at(v, '2026-12-20T09:00:00.000Z');
  const f2 = issueRun(v, 'f2');
  assert.equal(part(v, f2.runId, inv).iban, PLAIN_IBAN, 'a run issued afterwards follows currency_account');
  const cBefore = letter(v, f2.runId).base64;
  setting(v, 'dunning.reminder_account_after_cutover', 'frozen', 's3');
  assert.equal(letter(v, f2.runId).base64, cBefore, 'and keeps it after frozen is set again');
});

// --- Decision 3 -------------------------------------------------------------------------------------------------

test('decision 3, currency_account (default): the reminder names the EUR account with SCOR, frozen; the invoice keeps its v2.3 bill; a SCOR payment matches the invoice; guard 2 still refuses any other account', () => {
  const { w, id, qr, a } = frozenEurBeforeCutover('cut');
  const { runId } = issueRun(w, 'cut');
  const first = letter(w, runId);
  const p = first.qrParts.find((x) => x.documentId === id);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, PLAIN_IBAN);
  assert.match(p.reference, /^RF/);
  assert.equal(p.accountSource, 'cutover_account');
  assert.equal(p.accountFrozenAtIssue, true);
  assert.equal(p.accountMode, 'currency_account');
  assert.deepEqual(held(w, runId, id), { v: 1, rule: 'cutover', mode: 'currency_account', iban: PLAIN_IBAN, bankAccountId: a, from: 'currency_account', referenceType: 'SCOR', reference: p.reference });
  assert.equal(qrOf(w, id).swissQrPayload, qr.swissQrPayload, 'the invoice keeps its v2.3 bill');
  // Frozen: a second EUR account, an archive and the setting do not move the reprint.
  bankAccount(w, { name: 'EUR B', iban: OTHER_IBAN, key: 'cut-b' });
  ok(w.call('archive_bank_account', { bankAccountId: a, idempotencyKey: 'cut-arch' }), 'archive A');
  setting(w, 'dunning.reminder_account_after_cutover', 'frozen', 's-frozen');
  setting(w, 'invoices.currency_account_fallback', 'off', 's-off');
  assert.equal(letter(w, runId).base64, first.base64, 'byte for byte the issued reminder');
  // A payment that carries the reminder's SCOR reference and its amount names the invoice (A14/A21).
  const m = ok(w.call('match_qr_payment', { reference: p.reference, amountMinor: p.amountMinor, currency: 'EUR', valueDate: '2026-11-21' }), 'match');
  assert.equal(m.match.invoiceId, id, `the SCOR reference finds the invoice: ${JSON.stringify(m)}`);
  assert.equal(m.match.reference.kind, 'scor');
  assert.equal(m.match.confidence, 'high', JSON.stringify(m));
  // Guard 2 reads the database: the frozen reminder account passes, any other account with the reference does not.
  const creditor = JSON.parse(w.store.db.prepare('SELECT payload_json FROM document_snapshot WHERE document_id = ?').get(id).payload_json).bank.qrCreditor;
  const input = (iban) => ({
    iban,
    creditor,
    amountMinor: p.amountMinor,
    currency: 'EUR',
    debtor: { name: 'Beispiel Handel GmbH', street: 'Hauptstrasse', buildingNo: '7', postalCode: '10115', town: 'Berlin', country: 'DE' },
    referenceType: 'SCOR',
    reference: p.reference,
    unstructuredMessage: null,
    billingInfo: null,
    ebillIdentifier: null,
  });
  const guardCtx = { store: w.store, workspaceId: w.workspaceId };
  assert.ok(buildQrBillPayload(guardCtx, input(PLAIN_IBAN)).swissQrPayload.includes(PLAIN_IBAN), 'the account the item froze passes');
  assert.throws(() => buildQrBillPayload(guardCtx, input(OTHER_IBAN)), FrozenPaymentPartError, 'any other account with the reference is refused');
  // §H-TENANT: another workspace on the same store cannot borrow this item's admission.
  const { workspaceId: otherWs } = mintWorkspace(w.deps, 'Andere Werkstatt AG', 'cut-other');
  assert.doesNotThrow(() => buildQrBillPayload({ store: w.store, workspaceId: otherWs }, input(OTHER_IBAN)), 'no frozen invoice there: nothing to guard');
});

test('decision 3, `frozen`: D232\'s one source, no payment part after the cutover; a CHF reminder is not decided by D251 (NULL), a pre-cutover one stores its mode alone and prints its own QR-IBAN bill', () => {
  const { w, id } = frozenEurBeforeCutover('frz');
  setting(w, 'dunning.reminder_account_after_cutover', 'frozen', 's-frozen');
  const { runId } = issueRun(w, 'frz');
  const p = part(w, runId, id);
  assert.equal(p.hasQr, false);
  assert.equal(p.reason, 'qr_iban_chf_only');
  assert.equal(p.accountSource, 'frozen');
  assert.equal(p.accountMode, 'frozen');

  const v = world({ key: 'pre', at: BEFORE_CUTOVER });
  const eur = invoice(v, 'pre-eur');
  const chf = invoice(v, 'pre-chf', 'CHF');
  bankAccount(v, { name: 'EUR A', iban: PLAIN_IBAN, key: 'pre-a' });
  const pre = issueRun(v, 'pre');
  const e = part(v, pre.runId, eur);
  assert.equal(e.hasQr, true, 'before the cutover the QR-IBAN still carries the EUR reminder');
  assert.equal(e.iban, QR_IBAN);
  assert.equal(e.accountSource, 'frozen');
  // D251 x D174: the mode is stored whatever the run date (a re-issue dated from the cutover needs it); before the
  // cutover it is the mode alone, which reads as the invoice's own frozen account.
  assert.deepEqual(held(v, pre.runId, eur), { v: 1, rule: 'cutover', mode: 'currency_account' });
  assert.equal(e.accountMode, 'currency_account');
  at(v, AFTER_CUTOVER);
  const post = issueRun(v, 'post');
  const c = part(v, post.runId, chf);
  assert.equal(c.iban, QR_IBAN, 'CHF: the frozen QR-IBAN');
  assert.equal(c.accountSource, 'frozen');
  assert.equal(heldRaw(v, post.runId, chf), null);
});

test('decision 3 under `invoices.currency_account_fallback = off` and with two EUR accounts: the frozen reason, never a guess', () => {
  const { w, id } = frozenEurBeforeCutover('cut-off');
  bankAccount(w, { name: 'EUR B', iban: OTHER_IBAN, key: 'b' });
  const two = issueRun(w, 'two');
  assert.deepEqual(held(w, two.runId, id), { v: 1, rule: 'cutover', mode: 'currency_account', none: 'qr_iban_chf_only' });
  const { w: v, id: inv } = frozenEurBeforeCutover('cut-off-2');
  setting(v, 'invoices.currency_account_fallback', 'off', 'off');
  const r = issueRun(v, 'off');
  assert.equal(part(v, r.runId, inv).reason, 'qr_iban_chf_only');
  assert.equal(held(v, r.runId, inv).none, 'qr_iban_chf_only');
});

// --- A run issued before this change: develop's path exactly ------------------------------------------------------

/** A EUR legacy invoice with one EUR account, its reminder run issued after the cutover. */
function preChangeLegacy() {
  const w = world({ key: 'old' });
  const id = legacyInvoice(w, 'o1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  at(w, RUN_DAY);
  const { runId } = issueRun(w, 'o');
  return { w, id, runId };
}

/** A frozen QRR EUR invoice issued before the cutover, its reminder run issued after it. */
function preChangeCutover() {
  const { w, id } = frozenEurBeforeCutover('old-s1a');
  const { runId } = issueRun(w, 'old-s1a');
  return { w, id, runId };
}

/** What a build before D251 left on an issued run: no `reminder_account` (the column NULL, or absent on develop). */
function asIssuedBeforeD251(w, runId) {
  if (hasColumn(w)) w.store.db.prepare('UPDATE dunning_item SET reminder_account = NULL WHERE workspace_id = ? AND run_id = ?').run(w.workspaceId, runId);
}

test('a run issued before this change (NULL column) keeps develop\'s path, byte for byte, and nothing later moves it', () => {
  const legacy = preChangeLegacy();
  asIssuedBeforeD251(legacy.w, legacy.runId);
  const l = letter(legacy.w, legacy.runId);
  const p = l.qrParts.find((x) => x.documentId === legacy.id);
  assert.equal(p.hasQr, false, 'the reminder as develop printed it: the party snapshot QR-IBAN, which cannot carry EUR');
  assert.equal(p.reason, 'qr_iban_chf_only');
  assert.equal(p.accountSource, 'legacy_live');
  assert.equal(sha256(l.base64), GOLDEN.preChangeLegacyLetter, 'byte for byte the letter develop rendered');
  bankAccount(legacy.w, { name: 'EUR B', iban: OTHER_IBAN, key: 'b' });
  setting(legacy.w, 'dunning.legacy_reminder_account', 'profile_only', 's');
  assert.equal(letter(legacy.w, legacy.runId).base64, l.base64, 'and it stays put');

  const cut = preChangeCutover();
  asIssuedBeforeD251(cut.w, cut.runId);
  const c = letter(cut.w, cut.runId);
  const q = c.qrParts.find((x) => x.documentId === cut.id);
  assert.equal(q.accountSource, 'frozen');
  assert.equal(q.reason, 'qr_iban_chf_only');
  assert.equal(sha256(c.base64), GOLDEN.preChangeCutoverLetter, 'byte for byte the letter develop rendered');
  setting(cut.w, 'dunning.reminder_account_after_cutover', 'currency_account', 's');
  assert.equal(letter(cut.w, cut.runId).base64, c.base64);
});

// --- Idempotency, replay, §H-TENANT --------------------------------------------------------------------------------

test('idempotency: the issue replay writes nothing and the frozen value is the same; a read writes nothing; nothing rewrites it later', () => {
  const w = world({ key: 'idem' });
  const id = legacyInvoice(w, 'i1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const { runId, issued, key } = issueRun(w, 'i');
  const frozen = heldRaw(w, runId, id);
  assert.notEqual(frozen, null);
  const rows = () => w.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY id').all(w.workspaceId, runId);
  const before = { rows: rows(), counts: counts(w) };
  const replay = ok(w.call('issue_dunning_run', { runId, confirmed: true, idempotencyKey: key }), 'replay');
  assert.deepEqual(replay, issued, 'the replay answers the memo');
  assert.deepEqual(rows(), before.rows, 'no item row changes');
  assert.deepEqual(counts(w), before.counts);
  letter(w, runId);
  letter(w, runId);
  assert.deepEqual(counts(w), before.counts, 'get_dunning_pdf is a read: no audit row, no snapshot, no entry');
  assert.equal(w.call('issue_dunning_run', { runId, confirmed: true, idempotencyKey: 'i-other' }).ok, false, 'an issued run does not issue twice');
  assert.equal(heldRaw(w, runId, id), frozen);
});

test("§H-TENANT: another workspace's EUR account is never named on this workspace's legacy bill or frozen on its reminder", () => {
  const a = world({ key: 'ten-a' });
  const legacy = legacyInvoice(a, 't1');
  const { workspaceId: bId, accId: bAcc } = mintWorkspace(a.deps, 'Andere Werkstatt AG', 'ten-b');
  ok(
    getAction('create_bank_account').run(a.deps, { workspaceId: bId, name: 'EUR B', iban: PLAIN_IBAN, currency: 'EUR', ledgerAccountId: bAcc('1020'), idempotencyKey: 'b-eur' }),
    'b account',
  );
  assert.equal(qrOf(a, legacy).error, 'qr_iban_chf_only', 'A has no EUR account of its own');
  const { runId } = issueRun(a, 't');
  const p = part(a, runId, legacy);
  assert.equal(p.hasQr, false);
  assert.equal(p.iban, null);
  assert.deepEqual(held(a, runId, legacy), { v: 1, rule: 'legacy', mode: 'freeze', none: 'qr_iban_chf_only' }, 'only this workspace was read');
  assert.equal(getAction('get_dunning_pdf').run(a.deps, { workspaceId: bId, runId, debtorId: a.contactId }).ok, false, 'B cannot read the letter');
});

// --- Round 3: the unknown send outcome -----------------------------------------------------------------------------

test('round 3: the relay throws, the item stays `dispatching` (treated as sent) and ONE attempted row per frozen item names the run and the item, never an IBAN; a retry transmits and writes nothing', () => {
  const w = world({ key: 'throw', at: BEFORE_CUTOVER });
  const eur = legacyInvoice(w, 'e1');
  const chf = legacyInvoice(w, 'c1', 'CHF');
  const cut = invoice(w, 'cut');
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  at(w, RUN_DAY);
  const { runId } = issueRun(w, 't');
  assert.deepEqual(attempted(w), [], 'no attempt before a send');
  let calls = 0;
  const out = sendWith(w, runId, 't-send', { send: () => ((calls += 1), (() => { throw new Error('relay down'); })()) });
  assert.ok(out.thrown !== undefined || out.ok === false, `the throw surfaces: ${JSON.stringify(out)}`);
  assert.equal(calls, 1);
  const states = w.store.db.prepare('SELECT send_error, sent_at FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(w.workspaceId, runId);
  for (const s of states) assert.deepEqual(s, { send_error: 'dispatching', sent_at: null }, 'the outcome is unknown: the marker stays');
  const rows = attempted(w);
  assert.deepEqual(
    rows.map((r) => [r.entity_kind, r.entity_id, r.action]).sort(),
    [
      ['dunning_item', itemId(w, runId, eur), `reminder_account_attempted: ${runId} bank_account:${a}`],
      ['dunning_item', itemId(w, runId, chf), `reminder_account_attempted: ${runId} company_iban`],
      ['dunning_item', itemId(w, runId, cut), `reminder_account_attempted: ${runId} bank_account:${a}`],
    ].sort(),
    'one row per item whose letter carries an account frozen on it',
  );
  for (const r of rows) assert.doesNotMatch(r.action, REAL_IBANS, 'never the IBAN: audit text is hash-chained and unmaskable');
  // Treated as sent: a retry never calls the relay again and writes no second row.
  const retry = sendWith(w, runId, 't-send-2', { send: () => ((calls += 1), { ok: true, messageId: 'm' }) });
  ok(retry, 'retry');
  assert.equal(calls, 1, 'never a second transport call');
  assert.equal(retry.outcomes[0].outcome, 'send_outcome_unknown');
  assert.equal(attempted(w).length, 3);
});

test('round 3: the attempted row is written in the transaction that commits `dispatching`: when it cannot be written, nothing is claimed and the relay is never called', () => {
  const w = world({ key: 'atomic' });
  legacyInvoice(w, 'e1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const { runId } = issueRun(w, 'a');
  w.store.db.exec(
    "CREATE TRIGGER t_block_attempt BEFORE INSERT ON audit_log WHEN NEW.action LIKE 'reminder_account_attempted:%' BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  );
  let calls = 0;
  const out = sendWith(w, runId, 'a-send', { send: () => ((calls += 1), { ok: true, messageId: 'm' }) });
  w.store.db.exec('DROP TRIGGER t_block_attempt');
  assert.ok(out.thrown !== undefined || out.ok === false, JSON.stringify(out));
  assert.equal(calls, 0, 'no letter left without its attempted row');
  const s = w.store.db.prepare('SELECT send_error, sent_at FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, runId);
  assert.deepEqual(s, { send_error: null, sent_at: null }, 'the `dispatching` claim rolled back with the row');
  // Unblocked, the send goes out once, with one attempted row and its usual dispatch record.
  ok(sendWith(w, runId, 'a-send-2', { send: () => ((calls += 1), { ok: true, messageId: 'm' }) }), 'send');
  assert.equal(calls, 1);
  assert.equal(attempted(w).length, 1);
});

test('round 3: idempotent per item, run and act: a relay ok:false (nothing left) then ok:true writes ONE attempted row and the usual sent record; a fresh key replays nothing', () => {
  const w = world({ key: 'idem-send' });
  const id = legacyInvoice(w, 'e1');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'a' });
  const { runId } = issueRun(w, 's');
  const failed = sendWith(w, runId, 's-1', { send: () => ({ ok: false, reason: 'smtp_421' }) });
  assert.equal(failed.outcomes[0].outcome, 'send_failed');
  assert.equal(attempted(w).length, 1);
  assert.equal(w.store.db.prepare('SELECT send_error FROM dunning_item WHERE run_id = ?').get(runId).send_error, 'send_failed:smtp_421', 'ok:false clears the marker');
  ok(sendWith(w, runId, 's-2', { send: () => ({ ok: true, messageId: 'm' }) }), 'send');
  assert.equal(attempted(w).length, 1, 'the second attempt of the same item in the same run writes no second row');
  const dispatched = w.store.db.prepare("SELECT outcome FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND outcome = 'sent'").all(w.workspaceId, runId);
  assert.equal(dispatched.length, 1, 'the successful send writes its usual record');
  const after = counts(w);
  ok(sendWith(w, runId, 's-2', { send: () => assert.fail('a replay never transmits') }), 'replay');
  ok(sendWith(w, runId, 's-3', { send: () => assert.fail('a sent run never transmits') }), 'fresh key');
  assert.deepEqual(counts(w), after, 'nothing more is written');
  // A profile_only or frozen item carries no D251 account: no attempted row for it.
  const v = world({ key: 'idem-none' });
  setting(v, 'dunning.legacy_reminder_account', 'profile_only', 'p');
  legacyInvoice(v, 'p1', 'CHF');
  const r = issueRun(v, 'p');
  ok(sendWith(v, r.runId, 'p-send', { send: () => ({ ok: true, messageId: 'm' }) }), 'send');
  assert.deepEqual(attempted(v), []);
  assert.ok(id);
});

// --- Round 2 and round 3: the masked environment copy ----------------------------------------------------------------

/**
 * One debtor, one letter, four items, each freezing an account at issue: a pre-S1a EUR invoice (decision 2, the one
 * EUR account), TWO pre-S1a CHF invoices (decision 2, the company QR-IBAN with its QRR) and an S1a EUR invoice issued
 * on the QR-IBAN before the cutover (decision 3, the EUR account with SCOR). The send's relay throws, so the attempted
 * rows are in the chain the copy must still verify.
 */
function fourOnOneLetter(key) {
  const w = world({ key, at: BEFORE_CUTOVER });
  const legacyEur = legacyInvoice(w, `${key}-le`);
  const chf1 = legacyInvoice(w, `${key}-c1`, 'CHF');
  const chf2 = legacyInvoice(w, `${key}-c2`, 'CHF');
  const cutover = invoice(w, `${key}-cut`);
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: `${key}-a` });
  at(w, RUN_DAY);
  const { runId } = issueRun(w, key);
  sendWith(w, runId, `${key}-send`, { send: () => { throw new Error('relay down'); } });
  return { w, a, runId, legacyEur, chf1, chf2, cutover };
}

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`round 2 + 3, ${level}: the copy holds no real IBAN (item JSON, party snapshot, audit text, qrParts, the whole result, the decoded QR codes), one masked company IBAN per letter, QRR becomes SCOR, the chain verifies`, () => {
    const { w, a, runId, legacyEur, chf1, chf2, cutover } = fourOnOneLetter(`mask-${level}`);
    const db = w.store.db;
    // Control: each item froze a real IBAN, and the source letter asks for it in the JSON and in the QR graphic.
    assert.equal(held(w, runId, legacyEur).iban, PLAIN_IBAN);
    assert.equal(held(w, runId, chf1).iban, QR_IBAN);
    assert.equal(held(w, runId, chf1).referenceType, 'QRR');
    assert.equal(held(w, runId, cutover).iban, PLAIN_IBAN);
    const source = letter(w, runId);
    assert.match(JSON.stringify(source.qrParts), REAL_IBANS, 'control: the source letter names a real IBAN');
    const sourceIbans = decodedIbans(source.base64);
    assert.ok(sourceIbans.includes(QR_IBAN) && sourceIbans.includes(PLAIN_IBAN), `control: the decoder reads the real IBANs: ${JSON.stringify(sourceIbans)}`);
    assert.doesNotMatch(Buffer.from(source.base64, 'base64').toString('latin1'), REAL_IBANS, 'control: the PDF text bytes never carried the IBAN');
    assert.equal(attempted(w).length, 4, 'control: the attempted rows are in the chain');

    sanitize(db, level, w.workspaceId);

    // Nowhere the branch stores one: the item rows (reminder_account, party_snapshot) and the audit text.
    for (const r of db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ?').all(w.workspaceId)) {
      assert.doesNotMatch(JSON.stringify(r), REAL_IBANS, `a dunning_item keeps a real IBAN: ${JSON.stringify(r)}`);
    }
    for (const r of db.prepare('SELECT action FROM audit_log WHERE workspace_id = ?').all(w.workspaceId)) {
      assert.doesNotMatch(r.action, REAL_IBANS, `the audit text keeps a real IBAN: ${r.action}`);
    }
    const audit = ok(w.call('get_audit_log', {}), 'audit');
    assert.equal(audit.chainVerified, true, 'the hash chain still verifies after masking');

    // Masked consistently: an account's IBAN is its masked bank_account row's; the company IBAN is ONE per letter,
    // the masked party snapshot's; masked, not blanked, and the QRR of a test IBAN became SCOR.
    const maskedA = db.prepare('SELECT iban FROM bank_account WHERE workspace_id = ? AND id = ?').get(w.workspaceId, a).iban;
    assert.doesNotMatch(maskedA, REAL_IBANS);
    assert.equal(held(w, runId, legacyEur).iban, maskedA);
    assert.equal(held(w, runId, cutover).iban, maskedA);
    assert.equal(held(w, runId, legacyEur).bankAccountId, a);
    const company = held(w, runId, chf1).iban;
    assert.equal(held(w, runId, chf2).iban, company, 'one letter, one masked company IBAN');
    const snapIbans = new Set(
      db.prepare('SELECT party_snapshot FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(w.workspaceId, runId).map((r) => JSON.parse(r.party_snapshot).creditorIban),
    );
    assert.deepEqual([...snapIbans], [company], 'and the masked party snapshot of every item holds that same one');
    for (const id of [chf1, chf2]) {
      assert.equal(held(w, runId, id).referenceType, 'SCOR', 'a test IBAN is never a QR-IBAN: QRR becomes SCOR');
      assert.match(held(w, runId, id).reference, /^RF/);
      assert.equal(held(w, runId, id).mode, 'freeze');
    }

    // The copy's reprint: every part renders with a payment part, and nothing in the result carries a real IBAN.
    const pdf = ok(w.call('get_dunning_pdf', { runId, debtorId: w.contactId }), 'reprint on the copy').pdf;
    assert.doesNotMatch(JSON.stringify(pdf), REAL_IBANS, 'the whole result, qrParts included');
    for (const p of pdf.qrParts) assert.equal(p.hasQr, true, `the copy keeps its payment part: ${JSON.stringify(p)}`);
    const byId = (id) => pdf.qrParts.find((p) => p.documentId === id);
    assert.equal(byId(chf1).iban, company);
    assert.equal(byId(chf2).iban, company);
    assert.equal(byId(legacyEur).iban, maskedA);
    assert.equal(byId(cutover).iban, maskedA);
    const masked = decodedIbans(pdf.base64);
    for (const iban of masked) assert.doesNotMatch(String(iban), REAL_IBANS, 'the QR graphic carries no real IBAN');
    assert.deepEqual(new Set(masked), new Set([company, maskedA]), `the decoded codes name the one company IBAN and the masked A: ${JSON.stringify(masked)}`);
    const rest = handleRest('get_dunning_pdf', { workspaceId: w.workspaceId, runId, debtorId: w.contactId }, w.deps);
    assert.equal(rest.status, 200);
    assert.doesNotMatch(JSON.stringify(rest.body), REAL_IBANS, 'the REST twin on the copy too');
    w.store.close();
  });
}

// --- D174 re-issue: a re-issued letter is a new letter (owner, 26.11.2026) ------------------------------------------
//
// `dunning_fee_reverse` (default `dunning.refreeze = re-issue`) re-freezes an unsent letter without the fee and
// re-takes its party snapshot (D233). The account each item froze is resolved AGAIN in that transaction, under the
// rule and mode the item was ISSUED with, from the new snapshot's company IBAN, on the date the re-issued letter
// prints. The critic's FAIL: the snapshot moved to the new company IBAN while the item kept the old one, so the
// letter printed the old QR-IBAN with QRR next to the new creditor block (develop printed the new IBAN with SCOR).

/** D174: a level-1 fee that books (a fee attaches to CHF items only, so a EUR letter needs a CHF item to carry it). */
function feeLevels(w, key) {
  ok(
    w.call('set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 3000, bookFee: true, feeIncomeAccountId: w.accId('3600') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: `${key}-cfg`,
    }),
    'set_dunning_config',
  );
}

const reverseFee = (w, runId, key, extra = {}) =>
  ok(w.call('dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: key, ...extra }), 'dunning_fee_reverse');
const snapshotIbans = (w, runId, debtorId = w.contactId) =>
  [
    ...new Set(
      w.store.db
        .prepare('SELECT party_snapshot FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ?')
        .all(w.workspaceId, runId, debtorId)
        .map((r) => JSON.parse(r.party_snapshot).creditorIban),
    ),
  ];
const itemRows = (w, runId) => w.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY id').all(w.workspaceId, runId);
const ctxOf = (w, workspaceId = w.workspaceId) =>
  makeContext(w.store, { workspaceId, actor: 'user_1', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store: w.store, workspaceId, ids: w.deps.ids }) });
const reissueHelper = () => {
  assert.equal(typeof dunningPdf.reissueReminderAccounts, 'function', 'the build carries the re-issue resolver');
  return dunningPdf.reissueReminderAccounts;
};

/** The critic's reproduction (step for step, the call sequence `GOLDEN.reissueChfLetter` was captured with). */
function reissueChf(key, { nulled = false, before } = {}) {
  const w = world({ key });
  feeLevels(w, key);
  const id = legacyInvoice(w, `${key}-inv`, 'CHF');
  const { runId } = issueRun(w, key);
  if (nulled) asIssuedBeforeD251(w, runId);
  if (before !== undefined) before(w, runId, id);
  ok(w.call('set_creditor_profile', { iban: PLAIN_IBAN }), 'set_creditor_profile');
  const reversed = reverseFee(w, runId, `${key}-rev`);
  return { w, id, runId, reversed };
}

test('re-issue, the reproduction under `freeze`: a CHF legacy reminder re-issued after the profile IBAN changed names the new IBAN with SCOR, its row agrees with the letter, byte for byte develop\'s letter', () => {
  let issued;
  const { w, id, runId, reversed } = reissueChf('reissue-chf', {
    before: (v, run, doc) => {
      issued = { part: part(v, run, doc), held: held(v, run, doc) };
      // A later setting never reaches an issued item: the re-issue keeps the mode the item was issued with.
      setting(v, 'dunning.legacy_reminder_account', 'profile_only', 's-later');
    },
  });
  assert.equal(issued.part.iban, QR_IBAN, 'premise: issued on the profile QR-IBAN');
  assert.match(issued.part.reference, /^\d{27}$/, 'premise: with its QRR');
  assert.equal(issued.held.iban, QR_IBAN);
  assert.deepEqual(reversed.lettersReissuedItemIds, [itemId(w, runId, id)], 'premise: the letter was re-issued');
  assert.deepEqual(snapshotIbans(w, runId), [PLAIN_IBAN], 'premise: the re-issued letter re-took the party snapshot');

  const l = letter(w, runId);
  const p = l.qrParts.find((x) => x.documentId === id);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, PLAIN_IBAN, 'the re-issued letter asks for the profile IBAN it now prints as its creditor');
  assert.match(p.reference, /^RF/, 'a plain IBAN pairs with SCOR, never the QRR of the old QR-IBAN');
  assert.equal(p.accountMode, 'freeze', 'the mode the item was issued under, not today\'s profile_only');
  assert.deepEqual(held(w, runId, id), {
    v: 1,
    rule: 'legacy',
    mode: 'freeze',
    iban: PLAIN_IBAN,
    bankAccountId: null,
    from: 'workspace',
    referenceType: 'SCOR',
    reference: p.reference,
  });
  assert.deepEqual(decodedIbans(l.base64), [PLAIN_IBAN], 'the QR graphic names the new IBAN');
  assert.equal(sha256(l.base64), GOLDEN.reissueChfLetter, 'byte for byte the letter develop rendered for the same steps');
  const rest = handleRest('get_dunning_pdf', { workspaceId: w.workspaceId, runId, debtorId: w.contactId }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.pdf.base64, l.base64, 'the REST twin serves the re-issued letter');
});

test('re-issue, decision 1: a EUR legacy item in a run dated before the cutover, re-issued after it (letterDate today), names the EUR account with SCOR; under the run date it keeps its v2.3 QR-IBAN bill', () => {
  const build = (key, letterDate) => {
    const w = world({ key, at: BEFORE_CUTOVER });
    feeLevels(w, key);
    const eur = legacyInvoice(w, `${key}-eur`);
    invoice(w, `${key}-fee`, 'CHF');
    const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: `${key}-a` });
    const { runId } = issueRun(w, key);
    assert.equal(held(w, runId, eur).iban, QR_IBAN, 'premise: dated before the cutover, the profile QR-IBAN carries EUR');
    assert.equal(held(w, runId, eur).referenceType, 'QRR');
    at(w, AFTER_CUTOVER);
    reverseFee(w, runId, `${key}-rev`, letterDate === undefined ? {} : { letterDate });
    return { w, eur, a, runId };
  };
  const { w, eur, a, runId } = build('reissue-eur', 'today');
  assert.equal(ok(w.call('get_dunning_run', { runId }), 'view').debtors[0].letterDate, '2026-11-20', 'premise: the re-issued letter is dated after the cutover');
  const l = letter(w, runId);
  const p = l.qrParts.find((x) => x.documentId === eur);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, PLAIN_IBAN, 'from 14.11.2026 a EUR bill never names a QR-IBAN: the one EUR account');
  assert.match(p.reference, /^RF/, 'with SCOR');
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'legacy', mode: 'freeze', iban: PLAIN_IBAN, bankAccountId: a, from: 'currency_account', referenceType: 'SCOR', reference: p.reference });
  assert.ok(decodedIbans(l.base64).includes(PLAIN_IBAN));

  // Control: re-issued under the run date (the default), the letter is still dated before the cutover.
  const { w: v, eur: e2, runId: r2 } = build('reissue-eur-rundate', undefined);
  assert.equal(ok(v.call('get_dunning_run', { runId: r2 }), 'view').debtors[0].letterDate, '2026-11-10');
  assert.equal(held(v, r2, e2).iban, QR_IBAN, 'dated before the cutover: the QR-IBAN still carries the EUR bill');
  assert.equal(part(v, r2, e2).iban, QR_IBAN);
});

test('re-issue, decision 3 (`currency_account`): the item resolves its account again (A archived, B the one EUR account), SCOR, guard 2 admits it, the invoice keeps its v2.3 bill; under `frozen` it stays frozen', () => {
  const { w, id, qr, a } = frozenEurBeforeCutover('reissue-cut');
  feeLevels(w, 'reissue-cut');
  invoice(w, 'reissue-cut-fee', 'CHF');
  const { runId } = issueRun(w, 'reissue-cut');
  const first = held(w, runId, id);
  assert.equal(first.iban, PLAIN_IBAN, 'premise: issued naming A');
  assert.equal(first.bankAccountId, a);
  const b = bankAccount(w, { name: 'EUR B', iban: OTHER_IBAN, key: 'reissue-cut-b' });
  ok(w.call('archive_bank_account', { bankAccountId: a, idempotencyKey: 'reissue-cut-arch' }), 'archive A');
  setting(w, 'dunning.reminder_account_after_cutover', 'frozen', 's-later');
  reverseFee(w, runId, 'reissue-cut-rev');
  const p = part(w, runId, id);
  assert.equal(p.hasQr, true, `guard 2 reads the re-frozen row: ${JSON.stringify(p)}`);
  assert.equal(p.iban, OTHER_IBAN, 'a re-issued letter is a new letter: today\'s one EUR account');
  assert.equal(p.accountMode, 'currency_account', 'the mode it was issued under');
  assert.deepEqual(held(w, runId, id), { v: 1, rule: 'cutover', mode: 'currency_account', iban: OTHER_IBAN, bankAccountId: b, from: 'currency_account', referenceType: 'SCOR', reference: first.reference });
  assert.equal(p.reference, first.reference, 'the SCOR reference comes from the invoice number and does not move');
  assert.equal(qrOf(w, id).swissQrPayload, qr.swissQrPayload, 'the invoice keeps its v2.3 bill');

  // Issued under `frozen`, re-issued after `currency_account` is the setting: still D232's one source.
  const { w: v, id: inv } = frozenEurBeforeCutover('reissue-frz');
  feeLevels(v, 'reissue-frz');
  invoice(v, 'reissue-frz-fee', 'CHF');
  setting(v, 'dunning.reminder_account_after_cutover', 'frozen', 's1');
  const r = issueRun(v, 'reissue-frz');
  setting(v, 'dunning.reminder_account_after_cutover', 'currency_account', 's2');
  reverseFee(v, r.runId, 'reissue-frz-rev');
  assert.deepEqual(held(v, r.runId, inv), { v: 1, rule: 'cutover', mode: 'frozen' });
  assert.equal(part(v, r.runId, inv).reason, 'qr_iban_chf_only');
});

test('re-issue, `profile_only`: the mode stays (today\'s `freeze` never reaches it), and the letter takes the re-taken snapshot\'s IBAN with SCOR', () => {
  const w = world({ key: 'reissue-prof' });
  feeLevels(w, 'reissue-prof');
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 's1');
  const id = legacyInvoice(w, 'reissue-prof-inv', 'CHF');
  const { runId } = issueRun(w, 'reissue-prof');
  assert.equal(part(w, runId, id).iban, QR_IBAN, 'premise');
  setting(w, 'dunning.legacy_reminder_account', 'freeze', 's2');
  ok(w.call('set_creditor_profile', { iban: PLAIN_IBAN }), 'profile');
  reverseFee(w, runId, 'reissue-prof-rev');
  assert.deepEqual(held(w, runId, id), { v: 1, rule: 'legacy', mode: 'profile_only' }, 'the mode alone, as issued');
  const p = part(w, runId, id);
  assert.equal(p.accountMode, 'profile_only');
  assert.equal(p.iban, PLAIN_IBAN);
  assert.match(p.reference, /^RF/);
});

test('re-issue, a run issued before this change (NULL column): develop\'s path exactly, byte for byte, the column stays NULL', () => {
  const { w, id, runId } = reissueChf('reissue-null', { nulled: true });
  assert.equal(heldRaw(w, runId, id), null, 'the re-issue never writes a column the issue did not');
  const l = letter(w, runId);
  const p = l.qrParts.find((x) => x.documentId === id);
  assert.equal(p.iban, PLAIN_IBAN);
  assert.equal(p.accountSource, 'legacy_live');
  assert.equal(p.accountMode, null);
  assert.equal(sha256(l.base64), GOLDEN.reissueChfLetter, 'byte for byte the letter develop rendered');

  // A EUR legacy item with a NULL column, re-issued after the cutover under letterDate today: the ONE deliberate
  // departure from develop (owner, 26.11.2026, strict cutover). Develop judged the party snapshot's QR-IBAN by the
  // run date and printed a EUR QR-IBAN bill on a letter dated after 14.11.2026; the letter date now decides, so the
  // item has no payment part (`qr_iban_chf_only`). The CHF item of the same letter is develop's.
  const v = world({ key: 'reissue-null-eur', at: BEFORE_CUTOVER });
  feeLevels(v, 'reissue-null-eur');
  const eur = legacyInvoice(v, 'reissue-null-eur-inv');
  invoice(v, 'reissue-null-eur-fee', 'CHF');
  const r = issueRun(v, 'reissue-null-eur');
  asIssuedBeforeD251(v, r.runId);
  at(v, AFTER_CUTOVER);
  reverseFee(v, r.runId, 'reissue-null-eur-rev', { letterDate: 'today' });
  for (const row of itemRows(v, r.runId)) assert.equal(row.reminder_account, null);
  const e = letter(v, r.runId);
  const ep = e.qrParts.find((x) => x.documentId === eur);
  assert.equal(ep.accountSource, 'legacy_live');
  assert.equal(ep.hasQr, false, 'never the QR-IBAN on a EUR bill dated from the cutover');
  assert.equal(ep.reason, 'qr_iban_chf_only');
  assert.equal(ep.iban, null);
  const fee = e.qrParts.find((x) => x.documentId !== eur);
  assert.deepEqual([fee.hasQr, fee.iban, fee.currency], [true, QR_IBAN, 'CHF'], 'the CHF item keeps its QR-IBAN bill');
  assert.deepEqual(decodedIbans(e.base64).filter((x) => x !== null), [QR_IBAN], 'one code on the letter: the CHF one');
});

test('re-issue, idempotent: a second re-freeze of the same letter, a replay, a new key, the lazy send path and a read write nothing new', () => {
  const { w, id, runId } = reissueChf('reissue-idem');
  assert.equal(held(w, runId, id).iban, PLAIN_IBAN, 'premise: the first re-issue resolved the new IBAN');
  const before = { rows: itemRows(w, runId), counts: counts(w) };
  const ctx = ctxOf(w);
  assert.deepEqual(w.store.tx(() => refreezeUnsentWithoutFee(ctx, runId)), [], 'a second re-freeze finds nothing');
  const run = w.store.db.prepare('SELECT id, run_date FROM dunning_run WHERE workspace_id = ? AND id = ?').get(w.workspaceId, runId);
  assert.equal(w.store.tx(() => reissueHelper()(ctx, run, w.contactId)), 0, 'the same inputs resolve the same string: nothing to write');
  ok(w.call('dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: 'reissue-idem-rev' }), 'replay');
  assert.equal(w.call('dunning_fee_reverse', { runId, reason: 'Gebühr erlassen', idempotencyKey: 'reissue-idem-rev-2' }).error, 'already_reversed');
  letter(w, runId);
  w.call('get_dunning_run', { runId });
  assert.deepEqual(itemRows(w, runId), before.rows, 'no item row changes');
  assert.deepEqual(counts(w), before.counts, 'no audit row, entry or snapshot either');
  ok(sendWith(w, runId, 'reissue-idem-send', { send: () => ({ ok: true, messageId: 'm' }) }), 'send');
  assert.deepEqual(
    itemRows(w, runId).map((r) => r.reminder_account),
    before.rows.map((r) => r.reminder_account),
    'the send re-freezes nothing (the fee was reversed by the verb) and leaves the account',
  );
});

test('re-issue: a sent letter is never re-frozen (row, snapshot and bytes), a dispatching one neither; the unsent letter of the same run is', () => {
  const w = world({ key: 'reissue-sent' });
  feeLevels(w, 'reissue-sent');
  const mine = legacyInvoice(w, 'reissue-sent-a', 'CHF');
  // A second debtor on the same run, a third whose relay throws.
  const debtor = (name, n) =>
    ok(
      w.call('create_contact', {
        partyRole: 'customer',
        name,
        address: { street: 'Seeweg', houseNo: String(n), zip: '6000', city: 'Luzern', country: 'CH' },
        email: `kunde${n}@beispiel.example`,
        idempotencyKey: `reissue-sent-c${n}`,
      }),
      'contact',
    ).contact.id;
  const invoiceOf = (contactId, key) => {
    const doc = ok(
      w.call('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-10-01', lines: [{ description: 'Polsterarbeit', unitPriceMinor: 80000, taxCode: 'UST81' }], idempotencyKey: `${key}-doc` }),
      'create_document',
    ).document.id;
    ok(w.call('issue_invoice', { invoiceId: doc, idempotencyKey: `${key}-issue` }), 'issue');
    dropSnapshot(w, doc);
    return doc;
  };
  const b = debtor('Zweite Kundin AG', 2);
  const c = debtor('Dritte Kundin AG', 3);
  const theirs = invoiceOf(b, 'reissue-sent-b');
  const third = invoiceOf(c, 'reissue-sent-c');
  const { runId } = issueRun(w, 'reissue-sent');
  // Send only debtor A's letter: the relay accepts A, refuses B (nothing left, so B stays re-issuable), throws on C.
  w.deps.emailRelay = {
    send: (m) => {
      if (m.to === 'buchhaltung@beispiel-handel.example') return { ok: true, messageId: 'm-a' };
      if (m.to === 'kunde2@beispiel.example') return { ok: false, reason: 'smtp_421' };
      throw new Error('relay down');
    },
  };
  try {
    w.call('send_dunning_run', { runId, confirmed: true, idempotencyKey: 'reissue-sent-send' });
  } catch {
    /* the throw for C surfaces: its outcome is unknown, so it counts as sent */
  }
  const row = (doc) => w.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').get(w.workspaceId, runId, doc);
  assert.notEqual(row(mine).sent_at, null, 'premise: A was sent');
  assert.equal(row(theirs).sent_at, null, 'premise: B did not leave');
  assert.equal(row(third).send_error, 'dispatching', 'premise: C is unknown');
  const sentRow = row(mine);
  const dispatchingRow = row(third);
  const sentLetter = letter(w, runId).base64;
  ok(w.call('set_creditor_profile', { iban: PLAIN_IBAN }), 'profile');
  const reversed = reverseFee(w, runId, 'reissue-sent-rev');
  assert.deepEqual(reversed.lettersReissuedItemIds, [row(theirs).id], 'only the letter nothing of which left');
  assert.deepEqual(row(mine), sentRow, 'the sent letter\'s row is untouched, its account included');
  assert.deepEqual(row(third), dispatchingRow, 'the dispatching letter\'s row is untouched');
  assert.equal(letter(w, runId).base64, sentLetter, 'and its reprint is the mailed letter');
  assert.equal(JSON.parse(row(mine).reminder_account).iban, QR_IBAN);
  assert.equal(JSON.parse(row(theirs).reminder_account).iban, PLAIN_IBAN, 'the unsent letter took the new IBAN');
  assert.equal(JSON.parse(row(theirs).reminder_account).referenceType, 'SCOR');
  assert.equal(JSON.parse(row(theirs).party_snapshot).creditorIban, PLAIN_IBAN, 'and agrees with its own snapshot');
});

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`re-issue, ${level}: the masked copy masks the re-frozen account exactly as an issued one (A's masked IBAN, one company IBAN per letter, SCOR), no real IBAN anywhere`, () => {
    const w = world({ key: `reissue-mask-${level}`, at: BEFORE_CUTOVER });
    feeLevels(w, 'reissue-mask');
    const eur = legacyInvoice(w, 'reissue-mask-eur');
    const chf = legacyInvoice(w, 'reissue-mask-chf', 'CHF');
    const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'reissue-mask-a' });
    const { runId } = issueRun(w, 'reissue-mask');
    assert.equal(held(w, runId, eur).iban, QR_IBAN, 'premise: issued before the cutover on the company QR-IBAN');
    at(w, AFTER_CUTOVER);
    reverseFee(w, runId, 'reissue-mask-rev', { letterDate: 'today' });
    assert.equal(held(w, runId, eur).bankAccountId, a, 'premise: the re-issue moved the EUR item onto A');

    sanitize(w.store.db, level, w.workspaceId);
    for (const r of itemRows(w, runId)) assert.doesNotMatch(JSON.stringify(r), REAL_IBANS, `a dunning_item keeps a real IBAN: ${JSON.stringify(r)}`);
    const maskedA = w.store.db.prepare('SELECT iban FROM bank_account WHERE workspace_id = ? AND id = ?').get(w.workspaceId, a).iban;
    assert.equal(held(w, runId, eur).iban, maskedA, 'the re-frozen bank account takes its masked row\'s IBAN');
    const [company] = snapshotIbans(w, runId);
    assert.deepEqual(snapshotIbans(w, runId), [company], 'one masked company IBAN on the letter');
    assert.equal(held(w, runId, chf).iban, company, 'the re-frozen company IBAN takes the letter\'s pseudonym');
    assert.equal(held(w, runId, chf).referenceType, 'SCOR');
    assert.equal(ok(w.call('get_audit_log', {}), 'audit').chainVerified, true);
    const pdf = ok(w.call('get_dunning_pdf', { runId, debtorId: w.contactId }), 'reprint on the copy').pdf;
    assert.doesNotMatch(JSON.stringify(pdf), REAL_IBANS);
    for (const p of pdf.qrParts) assert.equal(p.hasQr, true, JSON.stringify(p));
    assert.deepEqual(new Set(decodedIbans(pdf.base64)), new Set([company, maskedA]));
    w.store.close();
  });
}

test("re-issue §H-TENANT: another workspace's EUR account is never resolved onto this workspace's re-issued letter, and a foreign context re-freezes nothing", () => {
  const w = world({ key: 'reissue-ten', at: BEFORE_CUTOVER });
  feeLevels(w, 'reissue-ten');
  const eur = legacyInvoice(w, 'reissue-ten-eur');
  invoice(w, 'reissue-ten-fee', 'CHF');
  const { runId } = issueRun(w, 'reissue-ten');
  const { workspaceId: bId, accId: bAcc } = mintWorkspace(w.deps, 'Andere Werkstatt AG', 'reissue-ten-b');
  ok(
    getAction('create_bank_account').run(w.deps, { workspaceId: bId, name: 'EUR B', iban: PLAIN_IBAN, currency: 'EUR', ledgerAccountId: bAcc('1020'), idempotencyKey: 'b-eur' }),
    'b account',
  );
  at(w, AFTER_CUTOVER);
  // A foreign context first: it reaches nothing of this run.
  const before = itemRows(w, runId);
  const foreign = ctxOf(w, bId);
  assert.deepEqual(w.store.tx(() => refreezeUnsentWithoutFee(foreign, runId)), []);
  assert.deepEqual(itemRows(w, runId), before);
  reverseFee(w, runId, 'reissue-ten-rev', { letterDate: 'today' });
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'legacy', mode: 'freeze', none: 'qr_iban_chf_only' }, 'A has no EUR account: the reason, never B\'s');
  const p = part(w, runId, eur);
  assert.equal(p.hasQr, false);
  assert.equal(p.reason, 'qr_iban_chf_only');
  assert.doesNotMatch(JSON.stringify(letter(w, runId).qrParts.filter((x) => x.documentId === eur)), /CH5800791123000889012/);
  // The resolver called with B's context reads and writes B only: this run's rows do not move.
  const after = itemRows(w, runId);
  const run = w.store.db.prepare('SELECT id, run_date FROM dunning_run WHERE workspace_id = ? AND id = ?').get(w.workspaceId, runId);
  assert.equal(w.store.tx(() => reissueHelper()(foreign, run, w.contactId)), 0);
  assert.deepEqual(itemRows(w, runId), after);
});

// --- A run dated before the cutover, re-issued on a letter dated after it (owner, 26.11.2026) --------------------
//
// (a) The mode is stored at issue for every item a later re-issue could need it for, whatever the run date: every
// legacy item, and every item of a frozen invoice whose account is a QR-IBAN on a non-CHF bill. (b) The letter date
// decides the account and the cutover, the renderer included: from 14.11.2026 no EUR bill names a QR-IBAN.

/** One letter, run dated before the cutover: a frozen QR-IBAN EUR invoice (a v2.3 QRR bill), a CHF one for the fee. */
function preCutoverFrozenEur(key, { mode } = {}) {
  const w = world({ key, at: BEFORE_CUTOVER });
  feeLevels(w, key);
  if (mode !== undefined) setting(w, 'dunning.reminder_account_after_cutover', mode, `${key}-mode`);
  const eur = invoice(w, `${key}-eur`);
  invoice(w, `${key}-fee`, 'CHF');
  const a = bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: `${key}-a` });
  const { runId } = issueRun(w, key);
  return { w, eur, a, runId };
}

test('pre-cutover run (a): a frozen QR-IBAN EUR item stores its mode at issue, and its letter is the one the run always printed, byte for byte the NULL-column path', () => {
  const { w, eur, runId } = preCutoverFrozenEur('pre-a');
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'cutover', mode: 'currency_account' }, 'the mode alone, stored whatever the run date');
  const issued = letter(w, runId);
  const p = issued.qrParts.find((x) => x.documentId === eur);
  assert.deepEqual([p.hasQr, p.iban, p.accountSource, p.accountMode], [true, QR_IBAN, 'frozen', 'currency_account'], 'the invoice\'s own v2.3 bill');
  assert.equal(p.reference, qrOf(w, eur).swissQrPayload.split('\r\n')[28], 'with its frozen QRR');
  asIssuedBeforeD251(w, runId);
  assert.equal(letter(w, runId).base64, issued.base64, 'the same bytes as an item with no stored value');
});

test('pre-cutover run re-issued after the cutover, (a) `currency_account`: the frozen QR-IBAN EUR item names the EUR account with SCOR; under the run date it keeps its QR-IBAN bill', () => {
  const { w, eur, a, runId } = preCutoverFrozenEur('pre-cur');
  at(w, AFTER_CUTOVER);
  reverseFee(w, runId, 'pre-cur-rev', { letterDate: 'today' });
  const p = part(w, runId, eur);
  assert.equal(p.hasQr, true, JSON.stringify(p));
  assert.equal(p.iban, PLAIN_IBAN, 'decision 3 on the letter date');
  assert.match(p.reference, /^RF/);
  assert.equal(p.accountSource, 'cutover_account');
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'cutover', mode: 'currency_account', iban: PLAIN_IBAN, bankAccountId: a, from: 'currency_account', referenceType: 'SCOR', reference: p.reference });

  // Control: re-issued under the run date, the letter is dated before the cutover and keeps its own bill.
  const { w: v, eur: e2, runId: r2 } = preCutoverFrozenEur('pre-cur-rd');
  at(v, AFTER_CUTOVER);
  reverseFee(v, r2, 'pre-cur-rd-rev');
  assert.deepEqual(held(v, r2, e2), { v: 1, rule: 'cutover', mode: 'currency_account' });
  assert.equal(part(v, r2, e2).iban, QR_IBAN);
});

test('pre-cutover run re-issued after the cutover, (a) `frozen`: D232\'s one source judged on the letter date, so no payment part (`qr_iban_chf_only`), never the QR-IBAN', () => {
  const { w, eur, runId } = preCutoverFrozenEur('pre-frz', { mode: 'frozen' });
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'cutover', mode: 'frozen' });
  assert.equal(part(w, runId, eur).iban, QR_IBAN, 'premise: before the cutover its own QR-IBAN bill');
  setting(w, 'dunning.reminder_account_after_cutover', 'currency_account', 'pre-frz-later');
  at(w, AFTER_CUTOVER);
  reverseFee(w, runId, 'pre-frz-rev', { letterDate: 'today' });
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'cutover', mode: 'frozen' }, 'the stored mode, never today\'s setting');
  const p = part(w, runId, eur);
  assert.deepEqual([p.hasQr, p.reason, p.iban, p.accountMode], [false, 'qr_iban_chf_only', null, 'frozen']);
});

test('pre-cutover run re-issued after the cutover, legacy EUR: `freeze` names the EUR account (above), `profile_only` has no payment part on the letter date; a CHF legacy item is unchanged', () => {
  const w = world({ key: 'pre-prof', at: BEFORE_CUTOVER });
  feeLevels(w, 'pre-prof');
  setting(w, 'dunning.legacy_reminder_account', 'profile_only', 'pre-prof-mode');
  const eur = legacyInvoice(w, 'pre-prof-eur');
  const chf = legacyInvoice(w, 'pre-prof-chf', 'CHF');
  bankAccount(w, { name: 'EUR A', iban: PLAIN_IBAN, key: 'pre-prof-a' });
  const { runId } = issueRun(w, 'pre-prof');
  assert.equal(part(w, runId, eur).iban, QR_IBAN, 'premise: dated before the cutover, the profile QR-IBAN carries EUR');
  at(w, AFTER_CUTOVER);
  reverseFee(w, runId, 'pre-prof-rev', { letterDate: 'today' });
  assert.deepEqual(held(w, runId, eur), { v: 1, rule: 'legacy', mode: 'profile_only' });
  const p = part(w, runId, eur);
  assert.deepEqual([p.hasQr, p.reason, p.iban], [false, 'qr_iban_chf_only', null], 'the party snapshot QR-IBAN on a EUR bill dated from the cutover: none');
  const c = part(w, runId, chf);
  assert.deepEqual([c.hasQr, c.iban], [true, QR_IBAN], 'CHF: the QR-IBAN, as always');
});

test('pre-cutover run re-issued after the cutover, (b) a NULL-column frozen QR-IBAN EUR item: no payment part, `qr_iban_chf_only`; not re-issued, it is develop\'s letter', () => {
  const { w, eur, runId } = preCutoverFrozenEur('pre-null');
  asIssuedBeforeD251(w, runId);
  const before = letter(w, runId);
  assert.equal(before.qrParts.find((x) => x.documentId === eur).iban, QR_IBAN, 'control: before a re-issue, the run date\'s letter');
  at(w, AFTER_CUTOVER);
  reverseFee(w, runId, 'pre-null-rev', { letterDate: 'today' });
  for (const row of itemRows(w, runId)) assert.equal(row.reminder_account, null, 'the re-issue never writes a NULL column');
  const p = part(w, runId, eur);
  assert.deepEqual([p.hasQr, p.reason, p.iban, p.accountSource], [false, 'qr_iban_chf_only', null, 'frozen']);
});

// --- The settings (D172) and the approval cards ----------------------------------------------------------------------

test('settings: two money-path, human-only `dun` keys of A15 next to dunning.frozen_null_account, live_audited gone, the copy in en and de-CH (du, real umlauts, no sharp s, no em dash)', () => {
  const keys = SETTINGS.map((s) => s.key);
  const at0 = keys.indexOf('dunning.frozen_null_account');
  assert.deepEqual(keys.slice(at0 + 1, at0 + 3), ['dunning.legacy_reminder_account', 'dunning.reminder_account_after_cutover']);
  const legacy = SETTINGS[at0 + 1];
  const cutover = SETTINGS[at0 + 2];
  assert.deepEqual(legacy.schema, { type: 'enum', values: ['freeze', 'profile_only'] });
  assert.equal(legacy.default, 'freeze');
  assert.deepEqual(cutover.schema, { type: 'enum', values: ['currency_account', 'frozen'] });
  assert.equal(cutover.default, 'currency_account');
  for (const def of [legacy, cutover]) {
    assert.equal(def.moneyPath, true);
    assert.equal(def.humanOnly, true);
    assert.equal(def.dialCapability, 'dun');
    assert.equal(def.area.id, 'A15');
    for (const text of [def.label.en, def.label['de-CH'], def.description.en, def.description['de-CH']]) {
      assert.equal(text.includes(String.fromCharCode(0x2014)), false, 'no em dash');
      assert.equal(text.includes(String.fromCharCode(0xdf)), false, 'Swiss German writes ss');
      assert.doesNotMatch(text, /live_audited/);
    }
    assert.match(def.description.en, /A run keeps the value it was issued with/);
    assert.match(def.description['de-CH'], /Ein Mahnlauf behält den Wert, mit dem er ausgestellt wurde/);
    assert.match(def.description['de-CH'], /\bdein\b/, 'du form');
  }
  assert.match(legacy.description['de-CH'], /Für eine Rechnung von vor der Festschreibung/);
  const fallback = SETTINGS.find((s) => s.key === 'invoices.currency_account_fallback');
  assert.match(fallback.description.en, /invoice issued before the freeze/);
  assert.match(fallback.description.en, /reminders/);
  assert.match(fallback.description['de-CH'], /Mahnungen/);
});

test('approval cards: the bank, profile and settings verbs say what can move (a pre-freeze invoice, a reminder on today\'s account, a re-issued one) and what keeps its account', () => {
  for (const verb of ['create_bank_account', 'update_bank_account', 'archive_bank_account', 'unarchive_bank_account', 'set_creditor_profile']) {
    const c = CONSEQUENCE_ENTRY_FOR_ACTION[verb];
    assert.ok(c !== undefined, `${verb} has a card`);
    assert.match(c.en, /pre-freeze invoice|older open invoice/, `${verb} en`);
    assert.match(c.en, /reminder on today's account/, `${verb} en`);
    // D251 x D174: a re-issued (unsent) reminder is a new letter and resolves its account again.
    assert.match(c.en, /re-issued/, `${verb} en`);
    assert.match(c['de-CH'], /ohne Festschreibung/, `${verb} de-CH`);
    // set_creditor_profile's de-CH says it through "mahnst" (the 220-character cap, r2 R2-1's required phrases).
    if (verb === 'set_creditor_profile') assert.match(c['de-CH'], /\bmahnst\b/, `${verb} de-CH`);
    else assert.match(c['de-CH'], /Mahnung(en)? mit Konto von heute/, `${verb} de-CH`);
    assert.match(c['de-CH'], /neu ausgestellt/, `${verb} de-CH`);
  }
  for (const verb of ['create_bank_account', 'update_bank_account', 'archive_bank_account', 'unarchive_bank_account']) {
    assert.match(CONSEQUENCE_ENTRY_FOR_ACTION[verb].en, /other reminders keep theirs/, verb);
  }
  const profile = CONSEQUENCE_ENTRY_FOR_ACTION.set_creditor_profile;
  assert.match(profile.en, /its unsent reminder re-issued/, 'a re-issued unsent reminder takes the profile\'s current IBAN');
  assert.doesNotMatch(profile.en, /no other/, 'no longer true: a re-issued reminder moves too');
  const reverse = CONSEQUENCE_ENTRY_FOR_ACTION.dunning_fee_reverse;
  assert.match(reverse.en, /re-issued as a new letter without the fee, and its account can move or drop/, 'D251 x D174: the verb that re-resolves says so');
  assert.doesNotMatch(reverse.en, /on today's account/, 'an S1a invoice whose frozen account carries the bill keeps it');
  assert.match(reverse['de-CH'], /ohne Gebühr neu ausgestellt, notfalls mit anderem oder ohne Zahlteil/);
  assert.match(profile['de-CH'], /wenn ihre unversandte Mahnung neu ausgestellt wird/);
  for (const verb of ['settings_set', 'settings_reset']) {
    const c = CONSEQUENCE_ENTRY_FOR_ACTION[verb];
    assert.match(c.en, /a reminder keeps its account until re-issued/);
    assert.match(c.en, /pre-freeze invoice or a reminder of one without a payment part can change/);
    assert.match(c['de-CH'], /Mahnungskonten bleiben bis zur Neuausstellung/);
  }
});
