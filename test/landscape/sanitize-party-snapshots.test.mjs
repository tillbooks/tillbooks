/**
 * Integration critic r2 (23.11.2026): a sanitized environment copy masks the party blocks frozen in
 * `dunning_item.party_snapshot` (A15 P2) and `document_snapshot.payload_json` (Verkauf S1a). The JSON is walked
 * and each identity field masked, so the copy stays renderable: the reminder still prints. Synthetic book.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};
const dayIso = (d) => `${d}T08:00:00.000Z`;

/**
 * Every party string of the seeded book: the debtor's and the creditor's identity and both accounts. The postal
 * code is a bare four-digit number, so it matches as a whole token only (\b6003\b): the pseudonym `Muster <6 hex>`
 * can carry the digits 6003 inside its random suffix (gate 10.12.2026), which is not a surviving real value. The
 * other alternatives hold letters outside 0-9a-f or are long enough that a 6-hex suffix cannot reproduce them.
 */
const PARTY = /Atelier Feldmann|Seestrasse|Luzern|\b6003\b|buchhaltung@feldmann\.example|CHE-123\.456\.789|Treuhand Muster|Bahnhofstrasse|CH4431999123000889012/;

function seeded() {
  let now = dayIso('2026-09-20');
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(call(deps, 'create_workspace', { name: 'Treuhand Muster GmbH', idempotencyKey: 'ws' }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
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
  return { store, deps, workspaceId, debtorId, invoiceId, runId };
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

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`${level}: no party string survives in dunning_item.party_snapshot or document_snapshot.payload_json, and the reminder still renders`, () => {
    const w = seeded();
    const db = w.store.db;
    const columns = () => ({
      party: db.prepare('SELECT party_snapshot AS v FROM dunning_item WHERE workspace_id = ?').all(w.workspaceId).map((r) => r.v),
      payload: db.prepare('SELECT payload_json AS v FROM document_snapshot WHERE workspace_id = ?').all(w.workspaceId).map((r) => r.v),
    });
    const before = columns();
    assert.ok(before.party.length > 0 && before.payload.length > 0, 'control: both snapshots exist');
    assert.match(before.party.join('\n'), /Atelier Feldmann/, 'control: the reminder snapshot names the debtor');
    assert.match(before.party.join('\n'), /Seestrasse/);
    assert.match(before.payload.join('\n'), /Atelier Feldmann/, 'control: the invoice snapshot names the debtor');

    sanitize(db, level, w.workspaceId);

    const after = columns();
    for (const v of after.party) assert.doesNotMatch(v, PARTY, `party_snapshot keeps a party string: ${v}`);
    for (const v of after.payload) assert.doesNotMatch(v, PARTY, `payload_json keeps a party string: ${v}`);
    // Masked, not blanked: the shape stays and a reprint renders from it.
    const snap = JSON.parse(after.party[0]);
    assert.equal(snap.v, 1);
    assert.equal(typeof snap.debtor.name, 'string');
    // D253 rebuild: a 4-digit postal code that is never the real one (no longer the fixed placeholder 0000).
    assert.match(snap.debtor.postalCode, /^\d{4}$/);
    assert.notEqual(snap.debtor.postalCode, '6003');
    assert.match(snap.debtorEmail, /@example\.invalid$/);
    const pdf = must(call(w.deps, 'get_dunning_pdf', { workspaceId: w.workspaceId, runId: w.runId, debtorId: w.debtorId }), 'reprint on the copy');
    assert.ok(pdf.pdf.byteLength > 0);
    w.store.close();
  });
}
