// @ts-nocheck
/**
 * D270 (owner, 12.12.2026), A11 US-A11.22: an invoice line without a VAT code is judged again on the ISSUE day.
 *
 * THE DEFECT. A draft written while the book was not VAT-registered carries lines without a code (none was needed).
 * Issued after the registration date, `buildInvoicePosting` posted those lines with no code, and the MWST return
 * reads coded lines only, so their turnover was missing from the return (Ziffer 200). The issue now asks the one `needs_tax_code` chokepoint
 * (`src/core/vat/needsTaxCode.ts`) on the day the issue act already read (A10's `issue_date`), and refuses before
 * anything is written. `invoices.issue_without_tax_code = allow` keeps the behaviour before D270 and says so: the issue
 * answer carries the warning `uncoded_line_not_in_vat_return` (critic F1).
 *
 * What bites: the refusal leaves no journal row, no audit-chain row and no consumed number (the next issue takes the
 * number the refused one would have had); a replayed key never double-posts; the setting and the registration are
 * read for the calling workspace only (§H-TENANT); the MCP verb, `transition_document` and the REST twin refuse alike.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names and amounts; published SIX sample IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { issueDayTaxCodeRefusal, issueInvoice, ISSUE_WITHOUT_TAX_CODE_KEY, UNCODED_LINE_NOT_IN_VAT_RETURN } from '../../dist/core/sales/invoice.js';
import { ISSUE_DAY } from '../../dist/core/sales/document.js';
import { settingDef } from '../../dist/core/settings/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

const SETUP = '2026-12-01T09:00:00.000Z';
/** A working day after the registration date (01.01.2027), the same day in Zurich and UTC. */
const AFTER = '2027-01-05T10:00:00.000Z';
/** A working day before it. */
const BEFORE = '2026-12-20T10:00:00.000Z';
/** 00:30 on 01.01.2027 in Zurich, still 31.12.2026 in UTC. */
const WINDOW = '2026-12-31T23:30:00.000Z';
const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN

const UNCODED = { description: 'Beratung ohne Code', quantityMilli: 1000, unitPriceMinor: 20000 };
const CODED = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/**
 * A book on a clock the test moves. `registration`: 'from2027' (a closed `none` era until 31.12.2026, registered
 * after), 'always' (registered throughout) or 'never' (not registered).
 */
function book(seed, { registration = 'from2027', zone, store: shared, clock: sharedClock, ids } = {}) {
  let now = SETUP;
  const clock = sharedClock ?? { now: () => now, set: (iso) => (now = iso) };
  const store = shared ?? new SqliteStore({ clock });
  const deps = { store, clock, ids: ids ?? sequenceIdGen(), actor: 'agent' };
  const workspaceId = must(call(deps, 'create_workspace', { name: `Werkstatt ${seed}`, idempotencyKey: `${seed}-ws` }), 'create_workspace').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  if (registration !== 'never') {
    must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
    must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  }
  if (registration === 'from2027') {
    store.db
      .prepare("INSERT INTO vat_method_era (workspace_id, valid_from, valid_to, method, timing, created_at, created_by) VALUES (?, '2000-01-01', '2026-12-31', 'none', 'soll', ?, 'owner')")
      .run(workspaceId, SETUP);
  }
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: `Werkstatt ${seed} GmbH`,
      address: { street: 'Erfundenweg', buildingNo: '7', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Gartenbau AG',
      address: { street: 'Wiesenstrasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'buchhaltung@fiktiv-gartenbau.example',
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const w = { seed, deps, store, clock, workspaceId, contactId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  if (zone !== undefined) setSetting(w, 'time.zone', zone);
  return w;
}

function setSetting(w, key, value) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), SETUP, 'owner');
}

function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

function draft(w, lines, iso = SETUP) {
  return must(at(w, iso, 'create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('doc') }), 'create_document').document.id;
}

const count = (w, sql) => w.store.db.prepare(sql).get(w.workspaceId).n;
/** Everything an issue writes that must stay untouched by a refusal, for one workspace. */
function footprint(w) {
  return {
    entries: count(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'),
    lines: count(w, 'SELECT COUNT(*) AS n FROM journal_line WHERE entry_id IN (SELECT id FROM journal_entry WHERE workspace_id = ?)'),
    audit: count(w, 'SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?'),
    seq: w.store.db.prepare('SELECT type, year, next_value FROM document_number_seq WHERE workspace_id = ? ORDER BY type, year').all(w.workspaceId),
    numbered: count(w, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND number IS NOT NULL'),
  };
}
const docRow = (w, id) => w.store.db.prepare('SELECT status, number, issue_date, posted_entry_id, tax_minor, total_minor FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
const entryLines = (w, entryId) =>
  w.store.db
    .prepare('SELECT a.number AS account, jl.debit_minor AS debit, jl.credit_minor AS credit FROM journal_line jl JOIN account a ON a.id = jl.account_id WHERE jl.entry_id = ? ORDER BY a.number, jl.debit_minor, jl.credit_minor')
    .all(entryId);

function assertRefused(res, w, before, { day, positions }) {
  assert.equal(res.ok, false, `expected a refusal: ${JSON.stringify(res)}`);
  assert.equal(res.error, 'needs_tax_code', JSON.stringify(res));
  assert.equal(res.issueDay, day, 'the refusal names the day judged');
  assert.deepEqual(res.positions, positions, 'the refusal names every uncoded line');
  assert.equal(res.position, positions[0]);
  assert.equal(res.setting, ISSUE_WITHOUT_TAX_CODE_KEY);
  assert.deepEqual(footprint(w), before, 'a refused issue writes nothing: no entry, no audit row, no number');
}

// --- the setting ------------------------------------------------------------------------------------------------

test('the setting: invoices.issue_without_tax_code, refuse by default, allow keeps the behaviour before D270, money path, human only', () => {
  const def = settingDef(ISSUE_WITHOUT_TAX_CODE_KEY);
  assert.ok(def, 'registered');
  assert.equal(def.default, 'refuse');
  assert.deepEqual([...def.schema.values], ['refuse', 'allow']);
  assert.equal(def.humanOnly, true);
  assert.equal(def.moneyPath, true);
  assert.equal(def.dialCapability, 'issue');
  assert.doesNotMatch(def.description['de-CH'], /ß/, 'de-CH: never ß');
  assert.match(def.description['de-CH'], /\bdein\b/, 'de-CH: du');
});

// --- the defect -------------------------------------------------------------------------------------------------

test('THE DEFECT: a draft written before the registration, issued after it, is refused needs_tax_code and writes nothing', () => {
  const w = book('d1');
  const id = draft(w, [CODED, UNCODED, { ...UNCODED, description: 'Reise ohne Code' }]);
  const before = footprint(w);
  const res = at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('issue') });
  assertRefused(res, w, before, { day: '2027-01-05', positions: [2, 3] });
  assert.equal(res.field, 'lines[1].taxCode');
  assert.equal(res.invoiceId, id);
  assert.deepEqual(docRow(w, id), { status: 'draft', number: null, issue_date: null, posted_entry_id: null, tax_minor: 0, total_minor: docRow(w, id).total_minor });
});

test('a refused issue consumes no number: the next issue takes the number the refused one would have had', () => {
  const w = book('d2');
  const control = book('d2c');
  const bad = draft(w, [UNCODED]);
  const good = draft(w, [CODED]);
  const controlGood = draft(control, [CODED]);
  assert.equal(at(w, AFTER, 'issue_invoice', { invoiceId: bad, idempotencyKey: w.key('bad') }).error, 'needs_tax_code');
  const issued = must(at(w, AFTER, 'issue_invoice', { invoiceId: good, idempotencyKey: w.key('good') }), 'issue the coded draft');
  const reference = must(at(control, AFTER, 'issue_invoice', { invoiceId: controlGood, idempotencyKey: control.key('good') }), 'control');
  assert.equal(docRow(w, good).number, docRow(control, controlGood).number, 'the first number of the series, no gap');
  assert.ok(issued.ok && reference.ok);
});

/** What an answer warns about uncoded lines; undefined for none. An issue also names what its paper lacks (A11 US-A11.7: this
 *  book has no MWST number), which is not this file's subject. */
const uncodedOf = (res) => {
  const own = (res.warnings ?? []).filter((x) => x.code === UNCODED_LINE_NOT_IN_VAT_RETURN);
  return own.length === 0 ? undefined : own;
};
/** The one warning an `allow` issue carries for `id`, judged on `day`. */
const uncodedWarning = (id, positions, day) => ({ code: UNCODED_LINE_NOT_IN_VAT_RETURN, invoiceId: id, positions, issueDay: day, setting: ISSUE_WITHOUT_TAX_CODE_KEY });

test('with the setting on allow the draft issues and posts as before D270, the uncoded line with no code, and the answer warns it is missing from the MWST return', () => {
  const w = book('d3');
  setSetting(w, ISSUE_WITHOUT_TAX_CODE_KEY, 'allow');
  const id = draft(w, [CODED, UNCODED]);
  const res = must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('issue') }), 'issue under allow');
  assert.deepEqual(uncodedOf(res), [uncodedWarning(id, [2], '2027-01-05')], 'critic F1: the warning names the invoice, the uncoded position, the day and the setting');
  const doc = docRow(w, id);
  assert.equal(doc.status, 'issued');
  assert.equal(doc.issue_date, '2027-01-05');
  // 100.00 at 8.1 % is 8.10 VAT; the uncoded 200.00 carries none.
  assert.equal(doc.tax_minor, 810);
  assert.equal(doc.total_minor, 10000 + 810 + 20000);
  const lines = entryLines(w, doc.posted_entry_id);
  const debit = lines.filter((l) => l.account === '1100').reduce((s, l) => s + l.debit, 0);
  const vat = lines.filter((l) => l.account === '2200').reduce((s, l) => s + l.credit, 0);
  assert.equal(debit, 30810, 'Debitoren carry the gross');
  assert.equal(vat, 810, 'output VAT only on the coded line');
  // Why the warning exists: the uncoded revenue leg carries no code, and the MWST return reads coded lines only.
  const revenue = w.store.db
    .prepare('SELECT jl.tax_code AS code FROM journal_line jl WHERE jl.entry_id = ? AND jl.credit_minor = 20000')
    .all(doc.posted_entry_id);
  assert.deepEqual(revenue, [{ code: null }], 'the uncoded revenue leg posts with no tax code');
});

test('critic F1: under allow the warning is the same on an idempotent retry, and transition_document carries it too', () => {
  const w = book('d3r');
  setSetting(w, ISSUE_WITHOUT_TAX_CODE_KEY, 'allow');
  const id = draft(w, [UNCODED, CODED, UNCODED]);
  const key = w.key('issue');
  const first = must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: key }), 'issue under allow');
  const after = footprint(w);
  const replay = must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: key }), 'replay');
  assert.deepEqual(uncodedOf(first), [uncodedWarning(id, [1, 3], '2027-01-05')]);
  assert.deepEqual(replay.warnings, first.warnings, 'a replay repeats the warning');
  assert.deepEqual(footprint(w), after, 'a replay writes nothing');
  const other = draft(w, [UNCODED]);
  const viaTransition = must(at(w, AFTER, 'transition_document', { documentId: other, to: 'issued', idempotencyKey: w.key('t') }), 'transition under allow');
  assert.deepEqual(uncodedOf(viaTransition), [uncodedWarning(other, [1], '2027-01-05')], 'the generic door carries the same warning');
});

test('critic F1: a fully coded invoice under allow carries no warning; under refuse an issue never carries one', () => {
  const w = book('d3c');
  setSetting(w, ISSUE_WITHOUT_TAX_CODE_KEY, 'allow');
  const coded = draft(w, [CODED]);
  const res = must(at(w, AFTER, 'issue_invoice', { invoiceId: coded, idempotencyKey: w.key('issue') }), 'coded issue under allow');
  assert.equal(uncodedOf(res), undefined, 'nothing uncoded, nothing to warn');
  const r = book('d3f');
  const pre = draft(r, [UNCODED]);
  const rid = draft(r, [CODED]);
  const early = must(at(r, BEFORE, 'issue_invoice', { invoiceId: pre, idempotencyKey: r.key('early') }), 'uncoded before registration');
  assert.equal(uncodedOf(early), undefined, 'refuse: no code was required on the issue day, so no warning either');
  const refused = must(at(r, AFTER, 'issue_invoice', { invoiceId: rid, idempotencyKey: r.key('issue') }), 'coded issue under refuse');
  assert.equal(uncodedOf(refused), undefined, 'refuse: a coded issue carries none');
});

test('a draft whose lines are all coded issues normally after the registration date', () => {
  const w = book('d4');
  const id = draft(w, [CODED, { ...CODED, description: 'Material', unitPriceMinor: 5000 }]);
  must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('issue') }), 'issue');
  const doc = docRow(w, id);
  assert.equal(doc.status, 'issued');
  assert.equal(doc.tax_minor, 810 + 405);
});

test('an uncoded draft issued BEFORE the registration date issues: the day judged is the issue day, not the clock of the check', () => {
  const w = book('d5');
  const id = draft(w, [UNCODED]);
  must(at(w, BEFORE, 'issue_invoice', { invoiceId: id, idempotencyKey: w.key('issue') }), 'issue before registration');
  const doc = docRow(w, id);
  assert.equal(doc.issue_date, '2026-12-20');
  assert.equal(doc.tax_minor, 0);
});

test('the day is the issue act\'s book day: at 00:30 on 01.01.2027 Zurich refuses, under time.zone = UTC (still 31.12) it issues', () => {
  const zurich = book('d6z');
  const zid = draft(zurich, [UNCODED]);
  const before = footprint(zurich);
  assertRefused(at(zurich, WINDOW, 'issue_invoice', { invoiceId: zid, idempotencyKey: zurich.key('issue') }), zurich, before, { day: '2027-01-01', positions: [1] });
  const utc = book('d6u', { zone: 'UTC' });
  const uid = draft(utc, [UNCODED]);
  must(at(utc, WINDOW, 'issue_invoice', { invoiceId: uid, idempotencyKey: utc.key('issue') }), 'UTC issue on 31.12');
  assert.equal(docRow(utc, uid).issue_date, '2026-12-31');
});

test('a book registered throughout refuses an uncoded draft too; a book never registered issues it', () => {
  const reg = book('d7r', { registration: 'always' });
  const rid = draft(reg, [UNCODED]);
  const before = footprint(reg);
  assertRefused(at(reg, AFTER, 'issue_invoice', { invoiceId: rid, idempotencyKey: reg.key('i') }), reg, before, { day: '2027-01-05', positions: [1] });
  const none = book('d7n', { registration: 'never' });
  const nid = draft(none, [UNCODED]);
  must(at(none, AFTER, 'issue_invoice', { invoiceId: nid, idempotencyKey: none.key('i') }), 'unregistered issue');
});

// --- critic F2: the handed issue day, not the clock day ---------------------------------------------------------

test('critic F2: an issue day handed down BEFORE the registration date issues an uncoded draft while the clock is after it', () => {
  const w = book('f2a');
  const id = draft(w, [UNCODED]);
  w.clock.set(AFTER);
  const ctx = wiredContext({ ...w.deps, actor: 'studio' }, w.workspaceId);
  const res = must(issueInvoice(ctx, { invoiceId: id, idempotencyKey: w.key('handed'), [ISSUE_DAY]: '2026-12-20' }), 'issue on a handed pre-registration day');
  assert.equal(uncodedOf(res), undefined);
  const doc = docRow(w, id);
  assert.equal(doc.status, 'issued');
  assert.equal(doc.issue_date, '2026-12-20', 'the handed day is the issue day');
  assert.equal(doc.tax_minor, 0, 'no code was required on that day');
});

test('critic F2, the mirror: an issue day handed down AFTER the registration date refuses, naming the handed day and not the clock day', () => {
  const w = book('f2b');
  const id = draft(w, [UNCODED]);
  const before = footprint(w);
  w.clock.set('2027-01-12T10:00:00.000Z');
  const ctx = wiredContext({ ...w.deps, actor: 'studio' }, w.workspaceId);
  const res = issueInvoice(ctx, { invoiceId: id, idempotencyKey: w.key('handed'), [ISSUE_DAY]: '2027-01-05' });
  assertRefused(res, w, before, { day: '2027-01-05', positions: [1] });
});

// --- every issue door -------------------------------------------------------------------------------------------

test('every door refuses alike: issue_invoice, transition_document to issued, and the REST twin', () => {
  const w = book('d8');
  const id = draft(w, [UNCODED]);
  const before = footprint(w);
  assertRefused(at(w, AFTER, 'transition_document', { documentId: id, to: 'issued', idempotencyKey: w.key('t') }), w, before, { day: '2027-01-05', positions: [1] });
  w.clock.set(AFTER);
  // The REST twin on a person's seat (an agent seat would draft a Vorschlag under the issue dial instead).
  const rest = handleRest('issue_invoice', { workspaceId: w.workspaceId, invoiceId: id, idempotencyKey: w.key('rest') }, { ...w.deps, actor: 'studio' });
  assert.notEqual(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.error, 'needs_tax_code', JSON.stringify(rest.body));
  assert.deepEqual(rest.body.positions, [1]);
  assert.deepEqual(footprint(w), before);
});

// --- idempotency ------------------------------------------------------------------------------------------------

test('idempotency unchanged: a refusal is not memoised, the fixed draft issues under the same key, and a replay posts nothing twice', () => {
  const w = book('d9');
  const id = draft(w, [UNCODED]);
  const key = w.key('issue');
  assert.equal(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: key }).error, 'needs_tax_code');
  must(at(w, AFTER, 'update_document', { documentId: id, patch: { lines: [{ ...UNCODED, taxCode: 'UST81' }] }, idempotencyKey: w.key('fix') }), 'code the line');
  const first = must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: key }), 'issue the fixed draft under the same key');
  const after = footprint(w);
  const replay = must(at(w, AFTER, 'issue_invoice', { invoiceId: id, idempotencyKey: key }), 'replay');
  assert.deepEqual(footprint(w), after, 'a replay writes nothing');
  assert.equal(replay.document?.number ?? replay.number, first.document?.number ?? first.number);
  assert.equal(docRow(w, id).tax_minor, 1620, '200.00 at 8.1 %');
  assert.equal(after.entries, 1);
});

// --- tenant -----------------------------------------------------------------------------------------------------

test('§H-TENANT: the setting and the registration are read for the calling workspace only', () => {
  let now = SETUP;
  const clock = { now: () => now, set: (iso) => (now = iso) };
  const store = new SqliteStore({ clock });
  const ids = sequenceIdGen();
  const a = book('ta', { registration: 'never', store, clock, ids });
  const b = book('tb', { registration: 'always', store, clock, ids });
  // A allows; B keeps the default. A is not registered; B is.
  setSetting(a, ISSUE_WITHOUT_TAX_CODE_KEY, 'allow');
  const aid = draft(a, [UNCODED]);
  const bid = draft(b, [UNCODED]);
  const bBefore = footprint(b);
  must(at(a, AFTER, 'issue_invoice', { invoiceId: aid, idempotencyKey: a.key('i') }), 'A issues (not registered)');
  assertRefused(at(b, AFTER, 'issue_invoice', { invoiceId: bid, idempotencyKey: b.key('i') }), b, bBefore, { day: '2027-01-05', positions: [1] });
  // A's allow never reaches B, and B's registration never reaches A: flip A back to refuse, A still issues (unregistered).
  setSetting(a, ISSUE_WITHOUT_TAX_CODE_KEY, 'refuse');
  const aid2 = draft(a, [UNCODED]);
  must(at(a, AFTER, 'issue_invoice', { invoiceId: aid2, idempotencyKey: a.key('i2') }), 'A issues under refuse: B registration does not leak');
  // The helper itself, called with A's context on B's draft lines, answers for A.
  const ctxA = wiredContext(a.deps, a.workspaceId);
  assert.equal(issueDayTaxCodeRefusal(ctxA, { id: bid }, [{ position: 1, tax_code: null }], '2027-01-05'), null);
  const ctxB = wiredContext(b.deps, b.workspaceId);
  assert.equal(issueDayTaxCodeRefusal(ctxB, { id: bid }, [{ position: 1, tax_code: null }], '2027-01-05')?.error, 'needs_tax_code');
  // An empty string is no code either.
  assert.deepEqual(issueDayTaxCodeRefusal(ctxB, { id: bid }, [{ position: 4, tax_code: 'UST81' }, { position: 7, tax_code: '' }], '2027-01-05')?.positions, [7]);
});
