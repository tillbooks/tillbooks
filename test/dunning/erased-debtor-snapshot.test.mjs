/**
 * D233 x C00 (integration critic blocker, 23.11.2026): an erased debtor never comes back through the
 * reminder's party snapshot.
 *
 * `issue_dunning_run` freezes the debtor's name, address and email per item (`dunning_item.party_snapshot`).
 * `contacts_anonymise` keeps that snapshot (it is the letter that was mailed, a retained record), so both
 * reads that serve it, `get_dunning_pdf` and `get_dunning_run`, apply S1a's rule exactly: a person holding
 * `export` reads it back, every agent seat and a person without `export` are refused.
 *
 * Everything dispatches through the registry, so the A24 gate is met as a real caller meets it. Synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};
const dayIso = (d) => `${d}T08:00:00.000Z`;

/** The letter's visible text: every content stream, inflated when compressed. */
function pdfText(base64) {
  const raw = Buffer.from(base64, 'base64');
  let text = raw.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw.toString('latin1'))) !== null) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    try {
      text += inflateSync(raw.subarray(start, end)).toString('latin1');
    } catch {
      /* uncompressed */
    }
  }
  return text;
}

const PERSONAL = /Atelier Feldmann|Seestrasse|Luzern|buchhaltung@feldmann\.example/;

test('an erased debtor: get_dunning_pdf and get_dunning_run refuse the frozen blocks to an agent seat and to a person without export', () => {
  let now = dayIso('2026-09-20');
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  const workspaceId = must(call(deps, 'create_workspace', { name: 'Treuhand Muster GmbH', idempotencyKey: 'ws' }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const studio = { ...deps, actor: 'studio' };
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Treuhand Muster GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'creditor',
  );
  const debtorId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Atelier Feldmann GmbH',
      address: { street: 'Seestrasse', houseNo: '12', zip: '6003', city: 'Luzern', country: 'CH' },
      email: 'buchhaltung@feldmann.example',
      idempotencyKey: 'c',
    }),
    'contact',
  ).contact.id;
  const invoiceId = must(
    call(deps, 'create_document', {
      workspaceId,
      type: 'invoice',
      contactId: debtorId,
      currency: 'CHF',
      dueDate: '2026-09-30',
      lines: [{ description: 'Polsterarbeit', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: 'd',
    }),
    'doc',
  ).document.id;
  must(call(deps, 'issue_invoice', { workspaceId, invoiceId, idempotencyKey: 'i' }), 'issue');
  must(
    call(deps, 'set_dunning_config', {
      workspaceId,
      levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, bookFee: false, feeMinor: 0, feeIncomeAccountId: null, showInterest: false, interestBp: 500, deadlineDays: 10 })),
      idempotencyKey: 'cfg',
    }),
    'config',
  );
  now = dayIso('2026-10-15');
  const runId = must(call(deps, 'propose_dunning_run', { workspaceId, idempotencyKey: 'p' }), 'propose').runId;
  must(call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'ir' }), 'issue run');

  // Control: before the erasure the agent reads the letter and the frozen blocks.
  const before = must(call(deps, 'get_dunning_pdf', { workspaceId, runId, debtorId }), 'pdf before');
  assert.match(pdfText(before.pdf.base64), /Atelier Feldmann/, 'control: the letter names the debtor');
  assert.equal(before.pdf.debtorEmail, 'buchhaltung@feldmann.example');
  assert.equal(must(call(deps, 'get_dunning_run', { workspaceId, runId }), 'run before').debtors[0].snapshot.debtor.name, 'Atelier Feldmann GmbH');

  // An open claim blocks an erasure (OR 958f): the invoice is cancelled first, the run record stays.
  must(call(studio, 'transition_document', { workspaceId, documentId: invoiceId, to: 'cancelled', idempotencyKey: 'x' }), 'cancel');
  must(call(studio, 'contacts_anonymise', { workspaceId, contactId: debtorId, idempotencyKey: 'erase' }), 'erase');

  // The erasure report names the retained snapshot, with its row.
  const kept = store.db.prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND debtor_id = ? AND party_snapshot IS NOT NULL').get(workspaceId, debtorId).n;
  assert.equal(kept, 1, 'the snapshot is retained (the letter that was mailed)');

  // 1. Every agent seat is refused the letter, and the run view withholds the blocks.
  const pdfAsAgent = call(deps, 'get_dunning_pdf', { workspaceId, runId, debtorId });
  assert.equal(pdfAsAgent.ok, false);
  assert.equal(pdfAsAgent.error, 'permission_denied');
  assert.equal(pdfAsAgent.reason, 'contact_erased');
  assert.doesNotMatch(JSON.stringify(pdfAsAgent), PERSONAL);
  const runAsAgent = must(call(deps, 'get_dunning_run', { workspaceId, runId }), 'run as agent');
  assert.equal(runAsAgent.debtors[0].snapshot, null);
  assert.equal(runAsAgent.debtors[0].snapshotRefused.error, 'permission_denied');
  assert.equal(runAsAgent.debtors[0].snapshotRefused.reason, 'contact_erased');
  assert.doesNotMatch(JSON.stringify(runAsAgent), PERSONAL, 'the run view carries nothing of the erased debtor');

  // 2. A person holding export (the owner) reads the retained record.
  const asOwner = must(call(studio, 'get_dunning_pdf', { workspaceId, runId, debtorId }), 'pdf as owner');
  assert.equal(asOwner.pdf.base64, before.pdf.base64, 'the retained letter is byte-identical for the export holder');
  assert.equal(must(call(studio, 'get_dunning_run', { workspaceId, runId }), 'run as owner').debtors[0].snapshot.debtor.name, 'Atelier Feldmann GmbH');

  // 3. A person WITHOUT export (narrowed to bookkeeper, which reads sales but does not export) is refused.
  must(call(studio, 'invite_member', { workspaceId, email: 'buchhalterin@muster.example', role: 'bookkeeper', idempotencyKey: 'inv' }), 'invite');
  const seat = must(call(studio, 'list_members', { workspaceId }), 'members').members.find((m) => m.actorId === 'studio');
  must(call(studio, 'set_role', { workspaceId, memberId: seat.memberId, role: 'bookkeeper' }), 'narrow');
  const pdfAsBookkeeper = call(studio, 'get_dunning_pdf', { workspaceId, runId, debtorId });
  assert.equal(pdfAsBookkeeper.ok, false);
  assert.equal(pdfAsBookkeeper.error, 'permission_denied');
  assert.equal(pdfAsBookkeeper.reason, 'contact_erased');
  const runAsBookkeeper = must(call(studio, 'get_dunning_run', { workspaceId, runId }), 'run as bookkeeper');
  assert.equal(runAsBookkeeper.debtors[0].snapshot, null);
  assert.doesNotMatch(JSON.stringify(runAsBookkeeper), PERSONAL);
  store.close();
});
