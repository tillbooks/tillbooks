/**
 * A15 slice P2 (D233): the reminder letter as mailed.
 *
 * - US-A15.7: issue freezes the party blocks per debtor; a reprint after a change of the creditor IBAN and the
 *   debtor address is byte-identical, PDF text and QR payload alike.
 * - US-A15.8: each item freezes the level's payment window; the letter names "zahlbar bis"; a policy change
 *   after issue never moves the printed date.
 * - US-A15.9: the Verzugszins counts from the day after the first reminder's deadline (the default), or from
 *   the due date under `dunning.interest_from` = `due_date`.
 * - US-A15.10: one note per currency, never a CHF and a EUR figure added together.
 *
 * Everything dispatches through the registry (`getAction(...).run`), so the A24 gate and the boundary checks
 * are covered as a real caller meets them. The clock is the test's own. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

const dayIso = (d) => `${d}T08:00:00.000Z`;

function world(name) {
  let now = dayIso('2026-09-20');
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): this suite is about the reminder, not the preflight
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Treuhand Muster GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const customerId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Säumig AG',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'debitor@kunde.example',
      idempotencyKey: `${name}-contact`,
    }),
    'create_contact',
  ).contact.id;
  return { deps, workspaceId, customerId, setNow: (d) => (now = dayIso(d)) };
}

function invoice(w, { tag, currency = 'CHF', dueDate = '2026-09-30', unitPriceMinor = 100000 }) {
  const documentId = must(
    call(w.deps, 'create_document', {
      workspaceId: w.workspaceId,
      type: 'invoice',
      contactId: w.customerId,
      currency,
      dueDate,
      lines: [{ description: 'Beratung', unitPriceMinor, taxCode: 'UST81' }],
      idempotencyKey: `${tag}-doc`,
    }),
    'create_document',
  ).document.id;
  must(call(w.deps, 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: documentId, idempotencyKey: `${tag}-issue` }), 'issue_invoice');
  return documentId;
}

/** Interest shown at levels 2 and 3 only; no fees, so the figures under test stand alone. */
function policy(w, { deadlineDays = 10, tag = 'cfg', showInterest = true } = {}) {
  const base = { bookFee: false, feeMinor: 0, feeIncomeAccountId: null, interestBp: 500, deadlineDays };
  must(
    call(w.deps, 'set_dunning_config', {
      workspaceId: w.workspaceId,
      levels: [
        { level: 1, daysOverdue: 10, showInterest, ...base },
        { level: 2, daysOverdue: 20, showInterest, ...base },
        { level: 3, daysOverdue: 30, showInterest, ...base },
      ],
      idempotencyKey: `${tag}-${w.workspaceId}`,
    }),
    'set_dunning_config',
  );
}

function proposeAndIssue(w, tag) {
  const proposed = must(call(w.deps, 'propose_dunning_run', { workspaceId: w.workspaceId, idempotencyKey: `${tag}-p` }), `propose ${tag}`);
  assert.notEqual(proposed.runId, null, `${tag}: something to chase`);
  must(call(w.deps, 'issue_dunning_run', { workspaceId: w.workspaceId, runId: proposed.runId, confirmed: true, idempotencyKey: `${tag}-i` }), `issue ${tag}`);
  return must(call(w.deps, 'get_dunning_run', { workspaceId: w.workspaceId, runId: proposed.runId }), `get ${tag}`);
}

/** Mail an issued run through a stub relay (the debtor has an email), on the world's clock. */
function sendRun(w, runId, tag) {
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: `m-${tag}` }) };
  const sent = must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: `${tag}-s` }), `send ${tag}`);
  delete w.deps.emailRelay;
  return sent;
}

function pdfOf(w, runId) {
  return must(call(w.deps, 'get_dunning_pdf', { workspaceId: w.workspaceId, runId, debtorId: w.customerId }), 'pdf').pdf;
}

/** The letter's visible text: every content stream, inflated when compressed. */
function pdfText(pdf) {
  const raw = Buffer.from(pdf.base64, 'base64');
  let text = raw.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw.toString('latin1'))) !== null) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    try {
      text += inflateSync(raw.subarray(start, end)).toString('latin1');
    } catch {
      /* uncompressed: already in `text` */
    }
  }
  return text;
}

const itemsOf = (run) => run.items;

// --- US-A15.8 + US-A15.9: the deadline and the interest start --------------------------------------------

test('US-A15.8/.9: level 1 names a deadline and no interest; level 2 counts 21 days from the day after it', () => {
  const w = world('p2-interest');
  invoice(w, { tag: 'a' });
  policy(w);

  w.setNow('2026-10-10');
  const first = proposeAndIssue(w, 'l1');
  const l1 = itemsOf(first)[0];
  assert.equal(l1.level, 1);
  assert.equal(l1.deadlineDays, 10, 'the level-1 window is frozen on the item');
  assert.equal(l1.payByDate, '2026-10-20', 'letter date 10.10 plus 10 days');
  assert.equal(first.debtors[0].payByDate, '2026-10-20', 'the letter group names the same deadline');
  assert.equal(l1.interestMinor, null, 'the letter that puts the debtor in default charges no default interest');
  assert.equal(l1.interestFrom, null);
  assert.match(pdfText(pdfOf(w, first.runId)), /zahlbar bis 20\.10\.2026/);

  w.setNow('2026-11-10');
  const second = proposeAndIssue(w, 'l2');
  const l2 = itemsOf(second)[0];
  assert.equal(l2.level, 2);
  assert.equal(l2.interestFrom, '2026-10-21', 'the day after the first reminder deadline');
  assert.equal(l2.interestDays, 21, '21.10 to 10.11, not the 41 days since the due date');
  // 108100 Rappen x 5% x 21/365, rounded once.
  assert.equal(l2.interestMinor, Math.round((108100 * 500 * 21) / (10000 * 365)));
  const text = pdfText(pdfOf(w, second.runId));
  assert.match(text, /seit 21\.10\.2026/);
  assert.match(text, /zahlbar bis 20\.11\.2026/);
});

test('US-A15.9: `dunning.interest_from` = `due_date` counts 41 days from the due date', () => {
  const w = world('p2-due');
  invoice(w, { tag: 'a' });
  policy(w);
  must(call({ ...w.deps, actor: 'studio' }, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_from', value: 'due_date', reason: 'Verfalltag vereinbart', idempotencyKey: 'set-due' }), 'settings_set');
  w.setNow('2026-10-10');
  proposeAndIssue(w, 'l1');
  w.setNow('2026-11-10');
  const l2 = itemsOf(proposeAndIssue(w, 'l2'))[0];
  assert.equal(l2.interestFrom, '2026-10-01');
  assert.equal(l2.interestDays, 41);
});

test('US-A15.8: a policy change after issue never moves the printed deadline', () => {
  const w = world('p2-freeze');
  invoice(w, { tag: 'a' });
  policy(w, { deadlineDays: 10, tag: 'c1' });
  w.setNow('2026-10-10');
  const run = proposeAndIssue(w, 'l1');
  const before = pdfOf(w, run.runId).base64;
  policy(w, { deadlineDays: 30, tag: 'c2' });
  assert.equal(pdfOf(w, run.runId).base64, before, 'the reprint is the letter mailed');
  assert.equal(itemsOf(must(call(w.deps, 'get_dunning_run', { workspaceId: w.workspaceId, runId: run.runId }), 'get'))[0].payByDate, '2026-10-20');
});

test('US-A15.8: deadlineDays outside 1 to 90 refuses invalid_input', () => {
  const w = world('p2-bounds');
  for (const deadlineDays of [0, 91]) {
    const res = call(w.deps, 'set_dunning_config', {
      workspaceId: w.workspaceId,
      levels: [{ level: 1, daysOverdue: 10, bookFee: false, feeMinor: 0, feeIncomeAccountId: null, showInterest: false, interestBp: 500, deadlineDays }],
      idempotencyKey: `b-${deadlineDays}`,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'invalid_input');
  }
});

// --- US-A15.7: the frozen party blocks -------------------------------------------------------------------

test('US-A15.7: a reprint after a new IBAN and a new debtor address is byte-identical', () => {
  const w = world('p2-snapshot');
  invoice(w, { tag: 'a' });
  policy(w);
  w.setNow('2026-10-10');
  const run = proposeAndIssue(w, 'l1');
  assert.equal(run.debtors[0].snapshot.debtor.town, 'Bern', 'get_dunning_run returns the snapshot');
  const before = pdfOf(w, run.runId);

  must(
    call(w.deps, 'set_creditor_profile', {
      workspaceId: w.workspaceId,
      creditorName: 'Treuhand Muster GmbH',
      address: { street: 'Neugasse', buildingNo: '9', zip: '8005', town: 'Zürich', country: 'CH' },
      qrIban: 'CH5604835012345678009',
    }),
    'new creditor profile',
  );
  must(
    call(w.deps, 'update_contact', {
      workspaceId: w.workspaceId,
      contactId: w.customerId,
      patch: { address: { street: 'Andere Strasse', houseNo: '7', zip: '4000', city: 'Basel', country: 'CH' } },
      idempotencyKey: 'move',
    }),
    'update_contact',
  );

  const after = pdfOf(w, run.runId);
  assert.equal(after.base64, before.base64, 'PDF bytes unchanged');
  assert.deepEqual(after.qrParts, before.qrParts, 'every QR part unchanged');
  assert.doesNotMatch(pdfText(after), /Basel|Neugasse/);
});

// --- US-A15.10: one note per currency --------------------------------------------------------------------

test('US-A15.10: a CHF and a EUR invoice get two interest lines, each in its own currency', () => {
  const w = world('p2-fx');
  must(
    call(w.deps, 'record_exchange_rate', {
      workspaceId: w.workspaceId,
      baseCurrency: 'EUR',
      rate: '0.9412',
      asOf: '2026-09-20',
      source: 'manual',
      method: 'daily',
      provenance: 'ESTV Tageskurs Verkauf (MWSTV Art. 45 Abs. 3)',
      idempotencyKey: 'fx',
    }),
    'record_exchange_rate',
  );
  invoice(w, { tag: 'chf' });
  invoice(w, { tag: 'eur', currency: 'EUR' });
  policy(w);
  must(call({ ...w.deps, actor: 'studio' }, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_from', value: 'due_date', reason: 'Verfalltag vereinbart', idempotencyKey: 'set-due' }), 'settings_set');
  w.setNow('2026-10-10');
  const run = proposeAndIssue(w, 'l1');
  const text = pdfText(pdfOf(w, run.runId));
  const notes = text.match(/Verzugszins[^\n]*?(CHF|EUR)/g) ?? [];
  const currencies = [...new Set(notes.map((n) => n.slice(-3)))].sort();
  assert.deepEqual(currencies, ['CHF', 'EUR'], `two notes, one per currency: ${JSON.stringify(notes)}`);
});

// --- Integration critic minor 4c: the interest counts from a SENT first reminder (dunning.interest_first_reminder)

const asPerson = (w) => ({ ...w.deps, actor: 'studio' });

test('minor 4c, `sent`: an issued first reminder nobody mailed starts no Verzugszins', () => {
  const w = world('p2-unsent');
  invoice(w, { tag: 'a' });
  policy(w);
  must(call(asPerson(w), 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_first_reminder', value: 'sent', reason: 'Wir mahnen per E-Mail', idempotencyKey: 'set-sent' }), 'settings_set');
  w.setNow('2026-10-10');
  proposeAndIssue(w, 'l1'); // issued, never sent
  w.setNow('2026-11-10');
  const l2 = itemsOf(proposeAndIssue(w, 'l2'))[0];
  assert.equal(l2.level, 2);
  assert.equal(l2.interestFrom, null, 'no default without a reminder the debtor received');
  assert.equal(l2.interestMinor, null);
});

test('minor 4c, default `issued`: the same unsent first reminder (a letter by post) counts from its letter date plus the deadline', () => {
  const w = world('p2-issued');
  invoice(w, { tag: 'a' });
  policy(w);
  w.setNow('2026-10-10');
  proposeAndIssue(w, 'l1');
  w.setNow('2026-11-10');
  const l2 = itemsOf(proposeAndIssue(w, 'l2'))[0];
  assert.equal(l2.interestFrom, '2026-10-21');
  assert.equal(l2.interestDays, 21);
  assert.equal(l2.interestMinor, Math.round((108100 * 500 * 21) / (10000 * 365)));
});

test('minor 4c, `sent`: a first reminder mailed late counts its deadline from the day it was sent', () => {
  const w = world('p2-late');
  invoice(w, { tag: 'a' });
  policy(w);
  must(call(asPerson(w), 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_first_reminder', value: 'sent', reason: 'Wir mahnen per E-Mail', idempotencyKey: 'set-sent' }), 'settings_set');
  w.setNow('2026-10-10');
  const first = proposeAndIssue(w, 'l1');
  w.setNow('2026-10-15');
  sendRun(w, first.runId, 'l1'); // letter dated 10.10, mailed 15.10
  w.setNow('2026-11-10');
  const l2 = itemsOf(proposeAndIssue(w, 'l2'))[0];
  assert.equal(l2.interestFrom, '2026-10-26', '15.10 plus 10 days, then the day after');
  assert.equal(l2.interestDays, 16, '26.10 to 10.11, both inclusive');
  assert.equal(l2.interestMinor, Math.round((108100 * 500 * 16) / (10000 * 365)), 'to the Rappen');
});

test('minor 4c: the key is registered with its default and owner', async () => {
  const { settingDef } = await import('../../dist/core/settings/registry.js');
  const d = settingDef('dunning.interest_first_reminder');
  assert.deepEqual(d.schema, { type: 'enum', values: ['issued', 'sent'] });
  assert.equal(d.default, 'issued', 'coordinator decision 23.11.2026: postal letters never get a sent_at');
  assert.equal(d.owningCapability, 'dun');
  assert.equal(d.humanOnly, true);
});
