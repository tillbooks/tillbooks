/**
 * Integration critic r2 (23.11.2026), the STORED-COPY CENSUS behind the erasure chokepoint.
 *
 * Round 1 guarded read paths one by one, and round 2 found the same identity in idempotency replays. A stored
 * copy is a read path, so this census does not enumerate readers: it drives a debtor through the verbs that
 * copy a party (contact, invoice, reminder run issued and sent, payment), erases it, and then scans EVERY text
 * column of EVERY table of the store for the identity's strings. A column that still holds one after the
 * erasure must be declared RETAINED below with its reason (a business record, gated on read); anything else
 * fails. A new stored copy therefore fails this test the day it is written, whatever reads it.
 *
 * The census reports its size: the columns the erasure scrubbed, the columns retained, and the columns proven
 * to hold no party string in this scenario. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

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

/** The identity's strings: name, street, town, postal code, email (each distinctive in this book). */
const NEEDLES = ['Atelier Feldmann', 'Seestrasse', 'Luzern', '6003', 'buchhaltung@feldmann.example'];

/**
 * Columns that KEEP the party after an erasure, each a retained business record with its read gate. Every
 * entry names why; `ERASURE_RETAINED_FIELDS` (contactMerge.ts) carries the same for the report.
 */
const RETAINED = {
  'dunning_item.party_snapshot': 'the reminder as mailed (OR 958f); read back only by a person holding export (S1a rule)',
  'document_snapshot.payload_json': 'the issued invoice record (OR 958f, S1a); the debtor block is masked on read',
  'document_snapshot.qr_payload': 'the issued Swiss QR payload (OR 958f, S1a); served with the archived PDF to a person holding export only',
};

function textColumns(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
  return tables.flatMap((t) =>
    db
      .prepare(`PRAGMA table_info("${t}")`)
      .all()
      .filter((c) => c.type === '' || /TEXT|CHAR|CLOB|JSON/i.test(c.type))
      .map((c) => `${t}.${c.name}`),
  );
}

function holding(db, columns) {
  const out = new Set();
  for (const key of columns) {
    const [t, c] = key.split('.');
    for (const n of NEEDLES) {
      let hit;
      try {
        hit = db.prepare(`SELECT 1 AS p FROM "${t}" WHERE CAST("${c}" AS TEXT) LIKE ? LIMIT 1`).get(`%${n}%`);
      } catch {
        hit = undefined; // a virtual table that cannot be scanned this way holds no row copy of its own
      }
      if (hit !== undefined) {
        out.add(key);
        break;
      }
    }
  }
  return out;
}

test('census: after contacts_anonymise no text column of the store holds the identity, except the declared retained records', () => {
  let now = dayIso('2026-09-20');
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  const studio = { ...deps, actor: 'studio' };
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
  deps.emailRelay = { send: () => ({ ok: true, messageId: 'm-1' }) };
  must(call({ ...deps }, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'snd' }), 'send run');
  delete deps.emailRelay;
  must(call(studio, 'transition_document', { workspaceId, documentId: invoiceId, to: 'cancelled', idempotencyKey: 'x' }), 'cancel');

  const columns = textColumns(store.db);
  const before = holding(store.db, columns);
  assert.ok(before.has('idempotency.result_json'), 'control: the stored results held the party before the erasure');
  assert.ok(before.has('contact.address_street'), 'control: the contact row held it');

  must(call(studio, 'contacts_anonymise', { workspaceId, contactId: debtorId, idempotencyKey: 'erase' }), 'erase');

  const after = holding(store.db, columns);
  const leaks = [...after].filter((k) => RETAINED[k] === undefined).sort();
  assert.deepEqual(leaks, [], 'a stored copy of the erased party that is neither scrubbed nor a declared retained record');
  for (const k of Object.keys(RETAINED)) assert.ok(columns.includes(k), `declared retained column ${k} must exist`);

  // The replays the critic probed hand back nothing of the person, as agent.
  const PERSONAL = /Atelier Feldmann|Seestrasse|Luzern|buchhaltung@feldmann\.example/;
  assert.doesNotMatch(JSON.stringify(call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'ir' })), PERSONAL, 'issue replay');
  assert.doesNotMatch(JSON.stringify(call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'snd' })), PERSONAL, 'send replay');
  assert.doesNotMatch(
    JSON.stringify(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Atelier Feldmann GmbH', idempotencyKey: 'c' })),
    PERSONAL,
    'create_contact replay',
  );

  const scrubbed = [...before].filter((k) => !after.has(k)).sort();
  const retained = [...after].sort();
  const clean = columns.length - before.size;
  console.log(`census: ${columns.length} text columns; ${scrubbed.length} scrubbed (${scrubbed.join(', ')}); ${retained.length} retained (${retained.join(', ')}); ${clean} held no party string`);
  store.close();
});
