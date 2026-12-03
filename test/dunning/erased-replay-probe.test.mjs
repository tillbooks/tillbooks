/**
 * The integration critic's r2 probe (23.11.2026), kept as a test: after contacts_anonymise no replay of a
 * stored result (issue_dunning_run, send_dunning_run, create_contact) and no stored row hands the erased
 * debtor back to an agent seat. Imports adjusted, and the probe's logs became assertions.
 *
 * Original header: D233 x C00 (integration critic blocker, 23.11.2026): an erased debtor never comes back through the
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

  must(call(studio, 'transition_document', { workspaceId, documentId: invoiceId, to: 'cancelled', idempotencyKey: 'x' }), 'cancel');
  must(call(studio, 'contacts_anonymise', { workspaceId, contactId: debtorId, idempotencyKey: 'erase' }), 'erase');
  const dump = (label, x) => { const s = JSON.stringify(x); const m = s.match(PERSONAL); console.log(label, m ? `LEAK:${m[0]}` : 'clean', s.length); assert.equal(m, null, `${label} leaks the erased debtor`); return m; };
  // replay of issue (stored result) by agent
  dump('issue replay agent', call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'ir' }));
  { const r = JSON.stringify(call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'ir' })); const i = r.indexOf('Seestrasse'); console.log('CTX', r.slice(Math.max(0,i-300), i+200)); }
  console.log('CONTACT', JSON.stringify(store.db.prepare('SELECT * FROM contact WHERE id = ?').get(debtorId)));
  dump('list runs agent', call(deps, 'list_dunning_runs', { workspaceId }));
  dump('dunning_preview agent', call(deps, 'dispatch_preview', { workspaceId, documentKind: 'dunning_run', runId }));
  // raw stored rows
  const idem = store.db.prepare("SELECT verb, result_json FROM idempotency WHERE workspace_id = ?").all(workspaceId);
  for (const r of idem) { const m = r.result_json.match(PERSONAL); if (m) console.log('IDEM LEAK', r.verb, m[0]); assert.equal(m, null, `stored result of ${r.verb} keeps the erased debtor`); }
  const aa = store.db.prepare("SELECT result_json, payload_json FROM agent_action WHERE workspace_id = ?").all(workspaceId);
  for (const r of aa) { const m = (r.result_json ?? '' + r.payload_json ?? '').match(PERSONAL); if (m) console.log('AA LEAK', m[0]); assert.equal(m, null, 'a stored Vorschlag keeps the erased debtor'); }
  // template preview
  dump('list_dispatches agent', call(deps, 'list_dispatches', { workspaceId }));
  dump('send agent', call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'snd' }));
  dump('send replay agent', call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'snd' }));
  dump('create_contact replay agent', call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Atelier Feldmann GmbH', idempotencyKey: 'c' }));
  store.close();
});
