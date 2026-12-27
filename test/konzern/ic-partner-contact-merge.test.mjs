// A46 K2 x C00 (landing fix 4): `ic_partner.contact_id` is RESOLVE ON READ (`CONTACT_REF_CLASSES`). The partner row is
// append-only, so a contact merge in the company's book leaves the row naming the duplicate. The one reader that
// answers it, the seat's `groupFactsOf`, follows the merge chain in its OWN book to the survivor; the group answers
// (`group_get`, `ic_partner_set`) carry no contact id at all, because the group layer reads no
// company table (US-A46.54). No verb writes a contact into the row yet, so the row is written through the port. Every
// company and contact is invented.
//
// Mutants proven 20.12.2026 (named in the commit message): `groupFactsOf` answering the raw contact_id reds the seat
// test; the chain walked without the seat's workspace_id reds the cross-book test.
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { groupFactsOf } from '../../dist/core/intercompany/groupFacts.js';
import { bindPort } from '../../dist/core/group/port.js';
import { call } from './fixture.mjs';
import { icWorld, STUDIO } from './k2-fixture.mjs';

function contact(deps, company, name, key) {
  const r = call(STUDIO(deps), 'create_contact', { workspaceId: company, partyRole: 'customer', kind: 'company', name, idempotencyKey: key });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.contact.id;
}

/** A partner row of `company` for `partner` naming `contactId`, through the port (no verb writes a contact yet). */
function partnerRow(deps, g, company, partner, contactId) {
  bindPort(deps.store).insertPartner(g, { companyWorkspaceId: company, partnerCompanyId: partner, contactId, defaultExpenseAccount: null, setBy: 'studio', at: '2026-07-01T08:00:00.000Z' });
}

const seatFacts = (deps, company) => groupFactsOf(makeContext(deps.store, { workspaceId: company, actor: 'studio', clock: deps.clock, ids: deps.ids }), '2026-07-16', 'intercompany');

function mergedWorld() {
  const w = icWorld();
  const dup = contact(w.deps, w.H, 'Muster Service GmbH (doppelt)', 'c-dup');
  const survivor = contact(w.deps, w.H, 'Muster Service GmbH', 'c-surv');
  partnerRow(w.deps, w.g, w.H, w.S, dup);
  const merged = call(STUDIO(w.deps), 'contacts_merge', { workspaceId: w.H, sourceId: dup, targetId: survivor, idempotencyKey: 'c-merge' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  return { ...w, dup, survivor };
}

test('a merge leaves the append-only partner row as it was: it still names the duplicate', () => {
  const w = mergedWorld();
  const raw = w.deps.store.db.prepare('SELECT contact_id FROM ic_partner WHERE group_id = ? AND company_workspace_id = ?').all(w.g, w.H);
  assert.deepEqual(raw.map((r) => r.contact_id), [w.dup]);
});

test('the group answers carry no contact id: a company\'s contact stays in its own book', () => {
  const w = mergedWorld();
  const overview = call(STUDIO(w.deps), 'group_get', { groupId: w.g });
  assert.equal(overview.ok, true, JSON.stringify(overview));
  assert.ok(Array.isArray(overview.partners) && overview.partners.length > 0, 'the overview lists the partner row');
  for (const p of overview.partners) assert.equal('contactId' in p, false);
  const set = call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: w.H, partnerCompanyId: w.S, defaultExpenseAccount: null, idempotencyKey: 'c-set' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal('contactId' in set.partner, false);
});

test('the seat reads the survivor in its own group facts', () => {
  const w = mergedWorld();
  const facts = seatFacts(w.deps, w.H);
  assert.equal(facts?.partners.find((p) => p.partnerCompanyId === w.S)?.contactId, w.survivor);
});

test('the chain is walked in the company\'s own book (§H-TENANT): another book\'s merge is never followed', () => {
  const w = icWorld();
  // A merge in Muster Service GmbH's book. A partner row of Muster Handel AG that names the other book's duplicate
  // (a foreign id, never a contact of its own) must not learn that book's survivor.
  const dup = contact(w.deps, w.S, 'Muster Kunde AG (doppelt)', 'c-o-dup');
  const survivor = contact(w.deps, w.S, 'Muster Kunde AG', 'c-o-surv');
  assert.equal(call(STUDIO(w.deps), 'contacts_merge', { workspaceId: w.S, sourceId: dup, targetId: survivor, idempotencyKey: 'c-o-merge' }).ok, true);
  partnerRow(w.deps, w.g, w.H, w.S, dup);
  assert.equal(seatFacts(w.deps, w.H)?.partners.find((p) => p.partnerCompanyId === w.S)?.contactId, dup);
});

test('a row with no contact stays null in the seat', () => {
  const w = icWorld();
  partnerRow(w.deps, w.g, w.H, w.S, null);
  assert.equal(seatFacts(w.deps, w.H)?.partners.find((p) => p.partnerCompanyId === w.S)?.contactId, null);
});
