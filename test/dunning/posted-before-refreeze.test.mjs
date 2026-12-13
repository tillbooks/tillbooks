// A15 money path, D254 owner's answer 2 after the landing (08.12.2026, "Yes, ask a reason"): a person mailed the
// ORIGINAL reminder (with its fee) and records `mark_dunning_letter_posted` only after `dunning_fee_reverse` re-froze
// the letter without the fee (D174). A `postedOn` before the re-freeze day is refused `changed_since_issue` with the
// cause `letter_refrozen` and needs a reason (audited as `posted_despite_changes`), under both `dunning.letter_date`
// values. A posting on or after the re-freeze day is unaffected.
//
// SYNTHETIC BY CONSTRUCTION: invented names, addresses and amounts; a published-format test QR-IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const VERB = 'mark_dunning_letter_posted';
const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** An issued run of 30.11.2026 whose one letter demands a Mahngebühr of 20.00, not yet sent. */
function world(name, { letterDate } = {}) {
  let now = '2026-09-15T08:00:00.000Z';
  const clock = { now: () => now };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Beispiel Werkstatt GmbH',
      address: { street: 'Lindenweg', buildingNo: '4', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  if (letterDate !== undefined) {
    must(call(deps, 'settings_set', { workspaceId, key: 'dunning.letter_date', value: letterDate, reason: 'Testfall', idempotencyKey: `${name}-ld` }), 'letter_date');
  }
  const customerId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Kundin AG',
      address: { street: 'Feldstrasse', houseNo: '9', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'buchhaltung@kundin.example',
      idempotencyKey: `${name}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const feeAccount = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3600'").get(workspaceId).id;
  const base = { bookFee: false, feeMinor: 0, feeIncomeAccountId: null, interestBp: 500, deadlineDays: 10, showInterest: false };
  must(
    call(deps, 'set_dunning_config', {
      workspaceId,
      levels: [
        { level: 1, daysOverdue: 10, ...base, bookFee: true, feeMinor: 2000, feeIncomeAccountId: feeAccount },
        { level: 2, daysOverdue: 20, ...base },
        { level: 3, daysOverdue: 30, ...base },
      ],
      idempotencyKey: `${name}-cfg`,
    }),
    'set_dunning_config',
  );
  const documentId = must(
    call(deps, 'create_document', {
      workspaceId,
      type: 'invoice',
      contactId: customerId,
      currency: 'CHF',
      dueDate: '2026-10-01',
      lines: [{ description: 'Reparatur', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${name}-doc`,
    }),
    'create_document',
  ).document.id;
  must(call(deps, 'issue_invoice', { workspaceId, invoiceId: documentId, idempotencyKey: `${name}-issue` }), 'issue_invoice');
  now = '2026-11-30T08:00:00.000Z';
  const runId = must(call(deps, 'propose_dunning_run', { workspaceId, idempotencyKey: `${name}-p` }), 'propose').runId;
  const issued = must(call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: `${name}-i` }), 'issue');
  assert.equal(issued.items[0].demandedFeeMinor, 2000, 'premise: the original letter demands the fee');
  return { deps, store, workspaceId, customerId, documentId, runId, setNow: (iso) => (now = iso) };
}

/** The fee is reversed on 03.12 (10:00 in Zurich): the unsent letter is re-frozen without it that day. */
function reverseOn3December(w) {
  w.setNow('2026-12-03T09:00:00.000Z');
  const res = must(call(w.deps, 'dunning_fee_reverse', { workspaceId: w.workspaceId, runId: w.runId, reason: 'Kulanz', idempotencyKey: 'rev' }), 'reverse');
  assert.equal(res.lettersReissuedItemIds.length, 1, 'premise: the unsent letter was re-frozen');
  w.setNow('2026-12-05T09:00:00.000Z');
}

const post = (w, input) => call(w.deps, VERB, { workspaceId: w.workspaceId, runId: w.runId, debtorId: w.customerId, ...input });
const count = (w, sql, ...p) => w.store.db.prepare(sql).get(...p).n;
const footprint = (w) =>
  JSON.stringify([
    count(w, 'SELECT COUNT(*) AS n FROM dunning_posting WHERE workspace_id = ?', w.workspaceId),
    count(w, 'SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?', w.workspaceId),
    w.store.db.prepare('SELECT id, sent_at FROM dunning_item WHERE workspace_id = ? ORDER BY id').all(w.workspaceId),
  ]);
const actionsOf = (w) =>
  w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' ORDER BY rowid").all(w.workspaceId).map((r) => r.action);

for (const letterDate of ['run_date', 'today']) {
  test(`owner answer 2 (dunning.letter_date = ${letterDate}): a posting dated before the re-freeze is refused letter_refrozen, writing nothing`, () => {
    const w = world(`refused-${letterDate}`, { letterDate });
    reverseOn3December(w);
    const before = footprint(w);
    const res = post(w, { postedOn: '2026-12-01', idempotencyKey: 'p1' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'changed_since_issue');
    assert.deepEqual(res.changedItems, [{ documentId: w.documentId, reason: 'letter_refrozen' }]);
    assert.equal(res.needs, 'reason');
    assert.equal(footprint(w), before, 'a refusal writes nothing');
    // The REST twin answers the same refusal.
    const rest = handleRest(VERB, { workspaceId: w.workspaceId, runId: w.runId, debtorId: w.customerId, postedOn: '2026-12-01', idempotencyKey: 'rest-1' }, w.deps).body;
    assert.equal(rest.error, 'changed_since_issue');
    assert.deepEqual(rest.changedItems, [{ documentId: w.documentId, reason: 'letter_refrozen' }]);
    // The earliest day is the run's own (the original letter's), under both values.
    const early = post(w, { postedOn: '2026-11-29', idempotencyKey: 'p0' });
    assert.equal(early.error, 'invalid_input');
    assert.equal(early.reason, 'before_letter_date');
    assert.equal(early.letterDate, '2026-11-30');
  });

  test(`owner answer 2 (dunning.letter_date = ${letterDate}): with a reason it is recorded, audited per item, and the replay writes nothing more`, () => {
    const w = world(`reason-${letterDate}`, { letterDate });
    reverseOn3December(w);
    const reason = 'Der Originalbrief lag am 1.12. auf der Post';
    const res = must(post(w, { postedOn: '2026-12-01', reason, idempotencyKey: 'p1' }), 'post with a reason');
    assert.deepEqual(res.changedItems, [{ documentId: w.documentId, reason: 'letter_refrozen' }]);
    assert.equal(res.reason, reason);
    assert.equal(res.postedOn, '2026-12-01');
    const row = w.store.db.prepare('SELECT posted_on, changed_items, reason FROM dunning_posting WHERE workspace_id = ?').get(w.workspaceId);
    assert.equal(row.posted_on, '2026-12-01');
    assert.deepEqual(JSON.parse(row.changed_items), [{ documentId: w.documentId, reason: 'letter_refrozen' }]);
    assert.equal(row.reason, reason);
    const actions = actionsOf(w);
    assert.ok(actions.includes('posted'), JSON.stringify(actions));
    assert.ok(actions.includes(`posted_despite_changes: letter_refrozen: ${reason}`), JSON.stringify(actions));
    // Idempotent: the same key replays, a new key finds the letter posted.
    const after = footprint(w);
    assert.deepEqual(post(w, { postedOn: '2026-12-01', reason, idempotencyKey: 'p1' }), res);
    const again = post(w, { postedOn: '2026-12-01', reason, idempotencyKey: 'p2' });
    assert.equal(again.error, 'already_posted');
    assert.equal(footprint(w), after, 'neither the replay nor the second key writes');
  });

  test(`owner answer 2 (dunning.letter_date = ${letterDate}): a posting on the re-freeze day or later is unaffected`, () => {
    const w = world(`after-${letterDate}`, { letterDate });
    reverseOn3December(w);
    const res = must(post(w, { postedOn: '2026-12-03', idempotencyKey: 'p1' }), 'post on the re-freeze day');
    assert.deepEqual(res.changedItems, []);
    assert.equal(res.reason, null);
    assert.ok(!actionsOf(w).some((a) => a.startsWith('posted_despite_changes')));
  });
}

test('owner answer 2: a letter never re-frozen posts as before (no letter_refrozen)', () => {
  const w = world('never-refrozen');
  w.setNow('2026-12-05T09:00:00.000Z');
  const res = must(post(w, { postedOn: '2026-12-01', idempotencyKey: 'p1' }), 'post');
  assert.deepEqual(res.changedItems, []);
});

test('owner answer 2, §H-TENANT: a re-freeze row of ANOTHER workspace naming this letter\'s item never makes it letter_refrozen', () => {
  const w = world('refreeze-tenant');
  const itemId = w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, w.runId).id;
  const other = must(call(w.deps, 'create_workspace', { name: 'Fremde Treuhand AG', idempotencyKey: 'refreeze-tenant-other' }), 'other').workspaceId;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare(
      `INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash)
       VALUES ('aud_foreign_refreeze', ?, 'dunning_item', ?, 'refreeze_without_fee', 'studio', '2026-12-03T09:00:00.000Z', NULL, 'x')`,
    )
    .run(other, itemId);
  w.store.db.pragma('foreign_keys = ON');
  w.setNow('2026-12-05T09:00:00.000Z');
  const res = must(post(w, { postedOn: '2026-12-01', idempotencyKey: 'p1' }), 'the posting is accepted');
  assert.deepEqual(res.changedItems, [], 'the other book\'s row is never read as this letter\'s re-freeze');
});
