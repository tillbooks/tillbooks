// @ts-nocheck
/**
 * The agent seam on the book's day (engine-book-day, critic r1 EBD-1). The critic's EBD-1 probe stops in its setup on
 * this branch and on the branch it reviewed: its quote line has no VAT code in a registered book, so `quotes_send`
 * answers `needs_tax_code` before the seam is reached. That probe stays as written (never weakened); this file drives
 * the same seam with a coded line so the finding itself is proven: at 00:30 local on the day after expiry the verb
 * calls the grant dead, and the seam (src/api/agent-gate.ts) must agree, drafting nothing and tracing nothing.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names and amounts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';


const SETUP = '2026-12-01T09:00:00.000Z';
/** 23:30 UTC on 31.12.2026: 00:30 on 01.01.2027 in Zurich (CET). The book's day is 01.01, the UTC day 31.12. */
const AFTER_LOCAL_MIDNIGHT = '2026-12-31T23:30:00.000Z';
const D1 = '2026-12-31';
const must = (res, what) => {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

/** A book (Zurich by default) whose clock the probe sets or swaps for a crossing clock. */
function book(seed, zone) {
  let impl = { now: () => SETUP };
  const clock = { now: () => impl.now(), set: (iso) => (impl = { now: () => iso }), use: (c) => (impl = c) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(getAction('create_workspace').run(deps, { name: `Probe ${seed}`, idempotencyKey: `${seed}-ws` }), 'create_workspace').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  if (zone !== undefined) {
    store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, 'time.zone', JSON.stringify(zone), SETUP, 'owner');
  }
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(getAction('vat_configure').run(deps, { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  const w = { deps, store, clock, workspaceId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  w.run = (name, input = {}, d = deps) => getAction(name).run(d, { workspaceId, ...input });
  w.setup = (name, input = {}) => {
    clock.set(SETUP);
    return must(w.run(name, input), name);
  };
  w.account = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return w;
}


for (const [zone, live] of [[undefined, false], ['UTC', true]]) {
  test(`EBD-1: at 23:30 UTC on 31.12 (${zone ?? 'Europe/Zurich'}), the seam and the verb agree on a grant that expires on 31.12`, () => {
    const w = book(`ebd1-${zone ?? 'zh'}`, zone);
    const contactId = w.setup('create_contact', { partyRole: 'customer', name: 'Fiktiv Kundin AG', idempotencyKey: w.key('c') }).contact.id;
    const quoteId = w.setup('quotes_create', { contactId, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 30000, taxCode: 'UST81' }], idempotencyKey: w.key('q') }).document.id;
    w.setup('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
    const grant = w.setup('portal_grant_create', { contactId, scopes: [{ kind: 'quote', id: quoteId }], expiresAt: D1, idempotencyKey: w.key('g') });
    w.setup('portal_grant_send', { grantId: grant.grantId, confirmed: true, idempotencyKey: w.key('gs') });

    w.clock.set(AFTER_LOCAL_MIDNIGHT);
    const verb = getAction('portal_resolve').run(w.deps, { token: grant.tokenOnce });
    assert.equal(verb.ok, live, `the verb: ${JSON.stringify(verb).slice(0, 200)}`);
    const rows = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM agent_action) AS drafted, (SELECT COUNT(*) FROM agent_call) AS traced').get();
    const before = rows();
    const res = handleRest('portal_quote_accept', { token: grant.tokenOnce, quoteId, idempotencyKey: w.key('pa') }, { ...w.deps, actor: 'agent' }).body;
    if (live) {
      // UTC book: 31.12 is still the grant's last day, so the seam sees a live token and drafts the act (develop's answer).
      assert.notDeepEqual(rows(), before, `a live token wrote no seam rows: ${JSON.stringify(res).slice(0, 200)}`);
    } else {
      // Zurich book: 01.01 is past the grant, so the seam refuses exactly as before: no trace row, no Vorschlag.
      assert.deepEqual(rows(), before, `the seam wrote rows for a dead token: ${JSON.stringify(res).slice(0, 200)}`);
      assert.equal(res.drafted, undefined, 'a Vorschlag to accept a quote under an expired grant was drafted');
    }
  });
}
