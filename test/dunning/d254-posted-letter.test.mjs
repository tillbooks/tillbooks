// @ts-nocheck
/**
 * D254 item 5 (owner, 27.11.2026): A REMINDER SENT BY POST COUNTS LIKE AN EMAILED ONE.
 *
 * `mark_dunning_letter_posted` records that a person put one debtor's reminder letter of an issued Mahnlauf in the
 * post, with the day it went out. One append-only `dunning_posting` row per item, the items' `sent_at` stamped (the
 * module's one "this letter has left" state), one audit row per item, and the run turns `sent` once every letter has
 * left. This suite holds the act end to end: the rows, the run view, idempotency (a replay, and a second posting
 * under a new key), every refusal (writing nothing), the race, the person-only gate over the engine, REST
 * (`handleRest`) and MCP (`callTool`), §H-TENANT, the append-only triggers, the send that follows, and the
 * Verzugszins start counted from the posting day.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names, the SIX sample QR-IBAN.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { settingDef } from '../../dist/core/settings/index.js';
import { asSeparateRequest } from '../../dist/core/time/day.js';

const VERB = 'mark_dunning_letter_posted';
const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

const dayIso = (d) => `${d}T08:00:00.000Z`;

/** One book on a clock the test moves, a customer with an email, a reminder policy with interest at levels 2 and 3. */
function world(name, { customers = 1, fee = false } = {}) {
  let now = dayIso('2026-09-20');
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
      creditorName: 'Muster Treuhand GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8001', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const customerIds = [];
  for (let i = 0; i < customers; i += 1) {
    customerIds.push(
      must(
        call(deps, 'create_contact', {
          workspaceId,
          partyRole: 'customer',
          name: `Beispiel Kunde ${i + 1} AG`,
          address: { street: 'Musterstrasse', houseNo: String(5 + i), zip: '3000', city: 'Bern', country: 'CH' },
          email: `debitor${i + 1}@kunde.example`,
          idempotencyKey: `${name}-contact-${i}`,
        }),
        'create_contact',
      ).contact.id,
    );
  }
  const base = { bookFee: false, feeMinor: 0, feeIncomeAccountId: null, interestBp: 500, deadlineDays: 10, showInterest: true };
  // Critic r3: a world whose first reminder books a Mahngebühr of 20.00, so a fee reversal can be dated.
  const feeAccount = fee ? store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3600'").get(workspaceId).id : null;
  const level1 = fee ? { ...base, bookFee: true, feeMinor: 2000, feeIncomeAccountId: feeAccount } : base;
  must(
    call(deps, 'set_dunning_config', {
      workspaceId,
      levels: [
        { level: 1, daysOverdue: 10, ...level1 },
        { level: 2, daysOverdue: 20, ...base },
        { level: 3, daysOverdue: 30, ...base },
      ],
      idempotencyKey: `${name}-cfg`,
    }),
    'set_dunning_config',
  );
  const w = { deps, store, workspaceId, customerId: customerIds[0], customerIds, setNow: (d) => (now = dayIso(d)) };
  for (const [i, c] of customerIds.entries()) invoice(w, c, `${name}-inv-${i}`);
  return w;
}

function invoice(w, contactId, tag) {
  const documentId = must(
    call(w.deps, 'create_document', {
      workspaceId: w.workspaceId,
      type: 'invoice',
      contactId,
      currency: 'CHF',
      dueDate: '2026-09-30',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${tag}-doc`,
    }),
    'create_document',
  ).document.id;
  must(call(w.deps, 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: documentId, idempotencyKey: `${tag}-issue` }), 'issue_invoice');
  return documentId;
}

function proposeAndIssue(w, tag) {
  const proposed = must(call(w.deps, 'propose_dunning_run', { workspaceId: w.workspaceId, idempotencyKey: `${tag}-p` }), `propose ${tag}`);
  must(call(w.deps, 'issue_dunning_run', { workspaceId: w.workspaceId, runId: proposed.runId, confirmed: true, idempotencyKey: `${tag}-i` }), `issue ${tag}`);
  return proposed.runId;
}

const post = (w, input, deps = w.deps) => call(deps, VERB, { workspaceId: w.workspaceId, ...input });
const runOf = (w, runId) => must(call(w.deps, 'get_dunning_run', { workspaceId: w.workspaceId, runId }), 'get_dunning_run');
const count = (w, sql, ...p) => w.store.db.prepare(sql).get(...p).n;
const postings = (w) => count(w, 'SELECT COUNT(*) AS n FROM dunning_posting WHERE workspace_id = ?', w.workspaceId);
const audits = (w) => count(w, 'SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?', w.workspaceId);
const sentItems = (w, runId) => count(w, 'SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND sent_at IS NOT NULL', w.workspaceId, runId);
/** Everything the act could write, so a refusal is proven to write nothing. */
const footprint = (w) => JSON.stringify([
  postings(w),
  audits(w),
  w.store.db.prepare('SELECT id, sent_at, send_error FROM dunning_item WHERE workspace_id = ? ORDER BY id').all(w.workspaceId),
  w.store.db.prepare('SELECT id, status, sent_at FROM dunning_run WHERE workspace_id = ? ORDER BY id').all(w.workspaceId),
]);

// --- The act ---------------------------------------------------------------------------------------------------

test('D254 item 5: posting a letter records its day, stamps the items as sent, audits each item and the run turns sent', () => {
  const w = world('post-one', { customers: 2 });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  w.setNow('2026-10-14');
  const before = audits(w);

  const res = must(post(w, { runId, debtorId: w.customerIds[0], postedOn: '2026-10-12', idempotencyKey: 'p-1' }), 'post');
  assert.equal(res.postedOn, '2026-10-12');
  assert.equal(res.letterDate, '2026-10-10');
  assert.equal(res.runStatus, 'issued', 'one letter of two left: the run is not sent yet');
  const rows = w.store.db.prepare('SELECT item_id, posted_on, recorded_by, recorded_at FROM dunning_posting WHERE workspace_id = ? AND run_id = ?').all(w.workspaceId, runId);
  assert.deepEqual(rows.map((r) => r.item_id), res.itemIds, 'one posting row per item of the letter');
  assert.ok(rows.every((r) => r.posted_on === '2026-10-12' && r.recorded_by === 'studio' && r.recorded_at === dayIso('2026-10-14')));
  const item = w.store.db.prepare('SELECT sent_at, send_error FROM dunning_item WHERE id = ?').get(res.itemIds[0]);
  assert.equal(item.sent_at, dayIso('2026-10-14'), 'sent_at is the moment it was recorded; the day it went out is posted_on');
  assert.equal(audits(w), before + res.itemIds.length, 'one audit row per item');
  assert.equal(
    count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND action = 'posted' AND entity_id = ?", w.workspaceId, res.itemIds[0]),
    1,
  );

  const view = runOf(w, runId);
  const g1 = view.debtors.find((g) => g.debtorId === w.customerIds[0]);
  const g2 = view.debtors.find((g) => g.debtorId === w.customerIds[1]);
  assert.equal(g1.sent, true);
  assert.equal(g1.postedOn, '2026-10-12', 'the run view names the posting day');
  assert.equal(g2.sent, false);
  assert.equal(g2.postedOn, null);
  assert.equal(view.items.find((i) => i.debtorId === w.customerIds[0]).postedOn, '2026-10-12');

  // The second letter, default day: today. Every letter has left, so the run is sent.
  const res2 = must(post(w, { runId, debtorId: w.customerIds[1], idempotencyKey: 'p-2' }), 'post 2');
  assert.equal(res2.postedOn, '2026-10-14', 'default: today');
  assert.equal(res2.runStatus, 'sent');
  assert.equal(runOf(w, runId).status, 'sent');
  assert.equal(runOf(w, runId).sentAt, dayIso('2026-10-14'));
});

test('D254 item 5: a posted letter is never emailed as well: send_dunning_run answers already_sent and calls no transport', () => {
  const w = world('post-then-send', { customers: 2 });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  must(post(w, { runId, debtorId: w.customerIds[0], idempotencyKey: 'p-1' }), 'post');
  const sentTo = [];
  w.deps.emailRelay = { send: (m) => { sentTo.push(m.to); return { ok: true, messageId: 'm-1' }; } };
  const sent = must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's-1' }), 'send');
  assert.deepEqual(sentTo, ['debitor2@kunde.example'], 'only the letter not posted is emailed');
  assert.equal(sent.outcomes.find((o) => o.debtorId === w.customerIds[0]).outcome, 'already_sent');
  assert.equal(sent.status, 'sent');
});

// --- Idempotent -------------------------------------------------------------------------------------------------

test('D254 item 5: idempotent: a replay answers the stored result and writes nothing; a new key is already_posted', () => {
  const w = world('post-idem');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const first = must(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-1' }), 'post');
  const after = footprint(w);
  w.setNow('2026-10-11');
  assert.deepEqual(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-1' }), first, 'the replay answers the stored result');
  assert.equal(footprint(w), after, 'the replay wrote nothing');
  const again = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'p-2' });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'already_posted');
  assert.equal(again.postedOn, '2026-10-10', 'the refusal names the day it went out');
  assert.equal(footprint(w), after, 'a second posting wrote nothing');
});

// --- Refusals ----------------------------------------------------------------------------------------------------

test('D254 item 5: every refusal writes nothing', () => {
  const w = world('post-refuse', { customers: 2 });
  w.setNow('2026-10-10');
  const proposed = must(call(w.deps, 'propose_dunning_run', { workspaceId: w.workspaceId, idempotencyKey: 'pp' }), 'propose').runId;
  const before = footprint(w);
  const refused = (input, error, what) => {
    const res = post(w, { idempotencyKey: `k-${what}`, ...input });
    assert.equal(res.ok, false, `${what}: ${JSON.stringify(res)}`);
    assert.equal(res.error, error, `${what}: ${JSON.stringify(res)}`);
    assert.equal(footprint(w), before, `${what} wrote something`);
    return res;
  };
  // A run not issued.
  const t = refused({ runId: proposed, debtorId: w.customerId }, 'illegal_transition', 'proposed');
  assert.equal(t.from, 'proposed');
  must(call(w.deps, 'issue_dunning_run', { workspaceId: w.workspaceId, runId: proposed, confirmed: true, idempotencyKey: 'pi' }), 'issue');
  const issued = footprint(w);
  const refusedNow = (input, error, what) => {
    const res = post(w, { runId: proposed, idempotencyKey: `k-${what}`, ...input });
    assert.equal(res.ok, false, `${what}: ${JSON.stringify(res)}`);
    assert.equal(res.error, error, `${what}: ${JSON.stringify(res)}`);
    assert.equal(footprint(w), issued, `${what} wrote something`);
    return res;
  };
  refusedNow({ runId: 'dr_nope', debtorId: w.customerId }, 'not_found', 'unknown run');
  refusedNow({ debtorId: 'ct_nope' }, 'not_found', 'a debtor without a letter');
  refusedNow({ debtorId: w.customerId, postedOn: '2026-10-11' }, 'invalid_input', 'after today');
  refusedNow({ debtorId: w.customerId, postedOn: '2026-10-09' }, 'invalid_input', 'before the letter date');
  refusedNow({ debtorId: w.customerId, postedOn: '10.10.2026' }, 'invalid_input', 'not a date');
  refusedNow({}, 'invalid_input', 'no debtor');
  // Emailed already.
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId: proposed, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  const emailed = footprint(w);
  const r = post(w, { runId: proposed, debtorId: w.customerId, idempotencyKey: 'k-emailed' });
  assert.equal(r.error, 'already_sent');
  assert.equal(footprint(w), emailed, 'already_sent wrote something');
});

/** A send through a relay that throws: the group stays `dispatching` (A11's m-1, the outcome is unknown). */
function throwingSend(w, runId, k) {
  w.deps.emailRelay = { send: () => { throw new Error('relay lost'); } };
  try {
    call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: k });
  } catch {
    // The transport's own error reaches the caller.
  }
  delete w.deps.emailRelay;
  assert.equal(w.store.db.prepare('SELECT send_error FROM dunning_item WHERE run_id = ?').get(runId).send_error, 'dispatching', 'premise');
}

const itemRow = (w, runId) => w.store.db.prepare('SELECT id, sent_at, send_error FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, runId);

test('D254 owner A: a letter whose email outcome is unknown (dispatching) CAN be marked posted; the posting is when it left', () => {
  const w = world('post-dispatching');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  throwingSend(w, runId, 's');
  w.setNow('2026-10-12');
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'p' }), 'post a dispatching letter');
  assert.equal(res.postedOn, '2026-10-11');
  assert.equal(res.runStatus, 'sent');
  const item = itemRow(w, runId);
  assert.equal(item.sent_at, dayIso('2026-10-12'), 'sent_at is the posting\'s stamp');
  assert.equal(item.send_error, null, 'the marker is settled by the posting');
  assert.equal(count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'posted'", w.workspaceId, item.id), 1);
  // A retry of the send never emails it (the posting is a sent letter) and never moves sent_at.
  const sentTo = [];
  w.deps.emailRelay = { send: (m) => { sentTo.push(m.to); return { ok: true, messageId: 'm' }; } };
  w.setNow('2026-10-13');
  must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's-2' }), 'retry');
  delete w.deps.emailRelay;
  assert.deepEqual(sentTo, []);
  assert.equal(itemRow(w, runId).sent_at, dayIso('2026-10-12'));
  // A second posting is refused, and a replay answers the stored result.
  assert.equal(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-2' }).error, 'already_posted');
  assert.deepEqual(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'p' }), res);
});

test('D254 owner A: an email delivered AFTER the letter was marked posted is recorded, and never overwrites the posting', () => {
  const w = world('post-late-success', { customers: 2 });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const first = w.customerIds[0];
  let posting = null;
  // The email of the first letter is on the wire (dispatching) when the person marks it posted; then the relay answers ok.
  w.deps.emailRelay = {
    send: (m) => {
      if (m.to === 'debitor1@kunde.example') {
        w.setNow('2026-10-11');
        posting = asSeparateRequest(() => must(post(w, { runId, debtorId: first, postedOn: '2026-10-11', idempotencyKey: 'p-wire' }), 'post while on the wire')); // a second request (D269)
        w.setNow('2026-10-12');
      }
      return { ok: true, messageId: `m-${m.to}` };
    },
  };
  const sent = must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  assert.ok(posting, 'premise: the posting landed while the email was on the wire');
  const firstItem = w.store.db.prepare('SELECT id, sent_at, send_error FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ?').get(w.workspaceId, runId, first);
  assert.equal(firstItem.sent_at, dayIso('2026-10-11'), 'sent_at stays the posting\'s, the late success never overwrites it');
  assert.equal(firstItem.send_error, null);
  const view = runOf(w, runId).debtors.find((g) => g.debtorId === first);
  assert.equal(view.postedOn, '2026-10-11');
  // The late success is kept: the dispatch record of the email, and an audit row on each item of the letter.
  const dispatch = w.store.db
    .prepare("SELECT outcome, sent_at FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND contact_id = ? AND outcome = 'sent'")
    .all(w.workspaceId, runId, first);
  assert.deepEqual(dispatch, [{ outcome: 'sent', sent_at: dayIso('2026-10-12') }]);
  assert.equal(
    count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? AND action = 'delivered_after_posting'", w.workspaceId, firstItem.id),
    1,
  );
  const outcome = sent.outcomes.find((o) => o.debtorId === first);
  assert.deepEqual([outcome.outcome, outcome.detail], ['sent', 'posted_first']);
  // The second letter is an ordinary email; the run is sent, and its sent_at is not moved by the late answer.
  const second = w.store.db.prepare('SELECT sent_at FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ?').get(w.workspaceId, runId, w.customerIds[1]);
  assert.equal(second.sent_at, dayIso('2026-10-12'));
  assert.equal(runOf(w, runId).status, 'sent');
});

test('D254 critic minor 2: the system actor (a rule, the scheduler) is refused human_only, and nothing is written', () => {
  const w = world('post-system');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const before = footprint(w);
  const res = post(w, { runId, debtorId: w.customerId, idempotencyKey: 'sys' }, { ...w.deps, actor: 'system' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'human_only');
  assert.equal(footprint(w), before);
});

test('D254 critic minor 4: today is the Swiss calendar day (Europe/Zurich), the day the Studio offers', () => {
  const w = world('post-zurich');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  // 23:30 UTC on 14.10 is 01:30 on 15.10 in Zurich (CEST): the person's today is the 15th.
  w.deps.clock.now = () => '2026-10-14T23:30:00.000Z';
  const later = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-16', idempotencyKey: 'z-0' });
  assert.equal(later.error, 'invalid_input', 'the 16th is after the Swiss today');
  assert.equal(later.today, '2026-10-15');
  const res = must(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'z-1' }), 'default day');
  assert.equal(res.postedOn, '2026-10-15', 'the default is the Swiss today, not the UTC date (14.10)');
});

test('D254 critic minor 4: a posting dated the Swiss today is accepted though the UTC date is still the day before', () => {
  const w = world('post-zurich-2');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  w.deps.clock.now = () => '2026-10-14T22:15:00.000Z'; // 00:15 on 15.10 in Zurich
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-15', idempotencyKey: 'z' }), 'post on the Swiss today');
  assert.equal(res.postedOn, '2026-10-15');
});

test('D254 item 5, the race: a send committed between the first check and the write refuses the posting whole', () => {
  const w = world('post-race');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const store = w.store;
  const original = store.rememberIdempotent.bind(store);
  let raced = false;
  store.rememberIdempotent = (workspaceId, key, verb, compute) => {
    if (verb === VERB && !raced) {
      raced = true;
      w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
      must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'race-send' }), 'race send');
      delete w.deps.emailRelay;
    }
    return original(workspaceId, key, verb, compute);
  };
  const before = postings(w);
  const res = post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-race' });
  store.rememberIdempotent = original;
  assert.equal(raced, true, 'premise: the window was reached');
  assert.equal(res.error, 'already_sent', JSON.stringify(res));
  // Only the in-transaction recheck names the send's moment: the row guard on the stamp refuses without it.
  assert.equal(res.sentAt, dayIso('2026-10-10'), `the recheck under the write lock refused: ${JSON.stringify(res)}`);
  assert.equal(postings(w), before, 'no posting row');
  // The refusal is not remembered: the same key answers the same refusal again.
  assert.equal(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-race' }).error, 'already_sent');
});

test('D254 item 5, the race isolated: a second posting committed inside the window is refused already_posted by the in-transaction recheck alone', () => {
  const w = world('post-race-2');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const store = w.store;
  const original = store.rememberIdempotent.bind(store);
  let raced = false;
  store.rememberIdempotent = (workspaceId, key, verb, compute) => {
    if (verb === VERB && !raced) {
      raced = true;
      // Another person posts the same letter under another key, between the first check and this write.
      must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-10', idempotencyKey: 'other-person' }), 'race posting');
    }
    return original(workspaceId, key, verb, compute);
  };
  const res = post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p-race' });
  store.rememberIdempotent = original;
  assert.equal(raced, true, 'premise: the window was reached');
  // Without the recheck the UNIQUE index would throw or the stamp guard answer already_sent: only the recheck under
  // the write lock answers already_posted with the other posting's day.
  assert.equal(res.error, 'already_posted', JSON.stringify(res));
  assert.equal(res.postedOn, '2026-10-10');
  assert.equal(postings(w), 1, 'one posting row, the other person\'s');
});

test('§H-TENANT, the Verzugszins start: another workspace\'s posting row naming this book\'s first reminder never moves the anchor', () => {
  const w = world('post-interest-tenant');
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_first_reminder', value: 'sent', reason: 'Wir mahnen per Post', idempotencyKey: 'set-sent' }), 'settings_set');
  w.setNow('2026-10-10');
  const first = proposeAndIssue(w, 'l1');
  // Emailed on 15.10: the deadline runs from the 15th.
  w.setNow('2026-10-15');
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId: first, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  // Another book's posting row naming this book's item, with a later day: read unscoped, it would be the dispatch day.
  const other = getAction('create_workspace').run(w.deps, { name: 'Fremde Treuhand AG', idempotencyKey: 'other-ws' }).workspaceId;
  const itemId = w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, first).id;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare("INSERT INTO dunning_posting (id, workspace_id, run_id, item_id, posted_on, recorded_by, recorded_at) VALUES ('dpost_foreign', ?, ?, ?, '2026-10-20', 'studio', ?)")
    .run(other, first, itemId, dayIso('2026-10-20'));
  w.store.db.pragma('foreign_keys = ON');
  w.setNow('2026-11-10');
  const l2 = runOf(w, proposeAndIssue(w, 'l2')).items[0];
  assert.equal(l2.level, 2);
  assert.equal(l2.interestFrom, '2026-10-26', 'the email of 15.10 plus 10 days, then the day after; never the other book\'s 20.10');
});

// --- Person only, over every face ---------------------------------------------------------------------------------

test('D254 item 5: person only: the agent seat is refused human_only on the engine, over REST and over MCP, and nothing is written', () => {
  const w = world('post-agent');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const before = footprint(w);
  const agent = { ...w.deps, actor: 'agent' };
  const input = { workspaceId: w.workspaceId, runId, debtorId: w.customerId, idempotencyKey: 'a-1' };
  assert.equal(call(agent, VERB, input).error, 'human_only', 'engine');
  const rest = handleRest(VERB, { ...input, idempotencyKey: 'a-2' }, agent).body;
  assert.equal(rest.ok, false, JSON.stringify(rest));
  assert.equal(rest.error, 'human_only', JSON.stringify(rest));
  assert.notEqual(rest.drafted, true, 'never drafted as a Vorschlag');
  const mcp = JSON.parse(callTool(agent, VERB, { ...input, idempotencyKey: 'a-3' }).content[0].text);
  assert.equal(mcp.error, 'human_only', JSON.stringify(mcp));
  assert.equal(footprint(w), before);
  assert.equal(count(w, 'SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?', w.workspaceId), 0, 'no Vorschlag was queued');
});

test('D254 item 5: a person posts over REST (handleRest) and over MCP (callTool), with the same answer shape', () => {
  const w = world('post-faces', { customers: 2 });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const rest = handleRest(VERB, { workspaceId: w.workspaceId, runId, debtorId: w.customerIds[0], postedOn: '2026-10-10', idempotencyKey: 'r-1' }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.ok, true);
  assert.equal(rest.body.postedOn, '2026-10-10');
  const mcp = JSON.parse(callTool(w.deps, VERB, { workspaceId: w.workspaceId, runId, debtorId: w.customerIds[1], postedOn: '2026-10-10', idempotencyKey: 'm-1' }).content[0].text);
  assert.equal(mcp.ok, true, JSON.stringify(mcp));
  assert.equal(mcp.runStatus, 'sent');
  assert.deepEqual(Object.keys(mcp).sort(), Object.keys(rest.body).sort());
});

// --- §H-TENANT ----------------------------------------------------------------------------------------------------

test('§H-TENANT: another workspace cannot post this book\'s letter, and its postings never reach this book\'s view', () => {
  const w = world('post-tenant');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const other = getAction('create_workspace').run(w.deps, { name: 'Fremde Werkstatt AG', idempotencyKey: 'other-ws' }).workspaceId;
  const before = footprint(w);
  const res = call(w.deps, VERB, { workspaceId: other, runId, debtorId: w.customerId, idempotencyKey: 't-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'not_found');
  assert.equal(footprint(w), before);
  // A posting row of the OTHER workspace naming this book's item is never read as this book's posting.
  const itemId = w.store.db.prepare('SELECT id FROM dunning_item WHERE run_id = ?').get(runId).id;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare("INSERT INTO dunning_posting (id, workspace_id, run_id, item_id, posted_on, recorded_by, recorded_at) VALUES ('dpost_x', ?, ?, ?, '2026-10-10', 'studio', ?)")
    .run(other, runId, itemId, dayIso('2026-10-10'));
  w.store.db.pragma('foreign_keys = ON');
  assert.equal(runOf(w, runId).debtors[0].postedOn, null, 'the other book\'s row is never read');
  const mine = must(post(w, { runId, debtorId: w.customerId, idempotencyKey: 't-2' }), 'own posting');
  assert.equal(mine.postedOn, '2026-10-10');
});

// --- Append-only --------------------------------------------------------------------------------------------------

test('D254 item 5: a posting is append-only: an UPDATE or a DELETE of its row aborts', () => {
  const w = world('post-append');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  must(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'p' }), 'post');
  assert.throws(() => w.store.db.prepare("UPDATE dunning_posting SET posted_on = '2026-10-01' WHERE workspace_id = ?").run(w.workspaceId), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM dunning_posting WHERE workspace_id = ?').run(w.workspaceId), /append-only/);
  assert.equal(postings(w), 1);
});

// --- The Verzugszins start ------------------------------------------------------------------------------------------

test('D254 item 5: under dunning.interest_first_reminder = sent, a posted first reminder starts the deadline on its posting day', () => {
  const w = world('post-interest');
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.interest_first_reminder', value: 'sent', reason: 'Wir mahnen per Post', idempotencyKey: 'set-sent' }), 'settings_set');
  w.setNow('2026-10-10');
  const first = proposeAndIssue(w, 'l1');
  // Mailed on 15.10, recorded on 20.10: the posting day counts, never the day it was recorded.
  w.setNow('2026-10-20');
  must(post(w, { runId: first, debtorId: w.customerId, postedOn: '2026-10-15', idempotencyKey: 'p' }), 'post');
  w.setNow('2026-11-10');
  const l2 = runOf(w, proposeAndIssue(w, 'l2')).items[0];
  assert.equal(l2.level, 2);
  assert.equal(l2.interestFrom, '2026-10-26', '15.10 plus 10 days, then the day after');
  assert.equal(l2.interestDays, 16);
});

test('D254 critic minor 3: the dunning.interest_first_reminder copy names a letter marked as sent by post, never "sent through TILL" only', () => {
  const def = settingDef('dunning.interest_first_reminder');
  assert.match(def.description.en, /marked as sent by post/);
  assert.match(def.description['de-CH'], /als per Post versandt markiert/);
  for (const text of [def.description.en, def.description['de-CH']]) {
    assert.doesNotMatch(text, /through TILL|über TILL/);
    assert.doesNotMatch(text, /\u2014/, 'no em dash');
  }
  assert.doesNotMatch(def.description['de-CH'], /ß/);
});

// --- Critic round 2 and the owner's answers of 28.11.2026 -----------------------------------------------------------

const EM_DASH = new RegExp(String.fromCharCode(0x2014));
const accIdOf = (w, number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
const documentOf = (w, runId) => w.store.db.prepare('SELECT document_id FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, runId).document_id;
const setSetting = (w, key, value, k) =>
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key, value, reason: 'Testfall', idempotencyKey: k }), `${key}=${value}`);

/** The customer pays the invoice in full on `date` (108'100: 1'000.00 plus 8.1 % VAT). */
function payInFull(w, documentId, date, k) {
  must(
    call(w.deps, 'record_payment', {
      workspaceId: w.workspaceId,
      direction: 'incoming',
      date,
      amountMinor: 108100,
      bankAccountId: accIdOf(w, '1020'),
      counterpartyKind: 'customer',
      counterpartyId: w.customerId,
      allocations: [{ documentId, amountMinor: 108100 }],
      intent: 'post_payment',
      idempotencyKey: k,
    }),
    'record_payment',
  );
}

test('D254 owner C: posting a letter whose invoice changed since issue is refused like the send, naming what changed, and writes nothing', () => {
  const w = world('post-changed');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const documentId = documentOf(w, runId);
  w.setNow('2026-10-13');
  payInFull(w, documentId, '2026-10-11', 'pay');
  const before = footprint(w);
  const refused = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', idempotencyKey: 'c-1' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'changed_since_issue');
  assert.deepEqual(refused.changedItems, [{ documentId, reason: 'paid' }], 'the refusal names the invoice and what changed');
  assert.equal(refused.needs, 'reason');
  assert.equal(footprint(w), before, 'the refusal wrote nothing');
  // The send refuses the same letter for the same cause.
  w.deps.emailRelay = { send: () => assert.fail('a changed letter is never emailed') };
  const sent = must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  assert.deepEqual(sent.outcomes[0].changedItems, refused.changedItems, 'the posting reuses the send\'s own check');
  // An empty reason is not a reason.
  const after = footprint(w);
  for (const reason of ['', '   ']) {
    const empty = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', reason, idempotencyKey: `c-empty-${reason.length}` });
    assert.equal(empty.error, 'invalid_input', JSON.stringify(empty));
    assert.equal(empty.field, 'reason');
  }
  assert.equal(footprint(w), after, 'an empty reason wrote nothing');
});

test('D254 owner C: a person records the changed letter with an explicit reason, audited on every item and kept on the posting', () => {
  const w = world('post-changed-reason');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const documentId = documentOf(w, runId);
  w.setNow('2026-10-13');
  payInFull(w, documentId, '2026-10-11', 'pay');
  const reason = 'Der Brief lag am 12.10. schon im Briefkasten';
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', reason, idempotencyKey: 'c-2' }), 'post with a reason');
  assert.deepEqual(res.changedItems, [{ documentId, reason: 'paid' }], 'the answer names what it overrode');
  assert.equal(res.reason, reason);
  const row = w.store.db.prepare('SELECT reason, changed_items FROM dunning_posting WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, runId);
  assert.equal(row.reason, reason);
  assert.deepEqual(JSON.parse(row.changed_items), [{ documentId, reason: 'paid' }]);
  for (const itemId of res.itemIds) {
    const actions = w.store.db
      .prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_item' AND entity_id = ? ORDER BY rowid")
      .all(w.workspaceId, itemId)
      .map((a) => a.action);
    assert.ok(actions.includes('posted'), JSON.stringify(actions));
    assert.ok(actions.includes(`posted_despite_changes: paid: ${reason}`), JSON.stringify(actions));
  }
  assert.equal(runOf(w, runId).debtors[0].postedOn, '2026-10-12');
  // Over REST the same input is accepted (the schema names reason), and MCP alike.
  const w2 = world('post-changed-rest');
  w2.setNow('2026-10-10');
  const run2 = proposeAndIssue(w2, 'l1');
  w2.setNow('2026-10-13');
  payInFull(w2, documentOf(w2, run2), '2026-10-11', 'pay');
  const rest = handleRest(VERB, { workspaceId: w2.workspaceId, runId: run2, debtorId: w2.customerId, postedOn: '2026-10-12', reason, idempotencyKey: 'r' }, w2.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.reason, reason);
  const mcp = JSON.parse(callTool(w2.deps, VERB, { workspaceId: w2.workspaceId, runId: run2, debtorId: w2.customerId, postedOn: '2026-10-12', reason, idempotencyKey: 'r' }).content[0].text);
  assert.deepEqual(mcp, rest.body, 'MCP replays the REST answer under the same key');
});

test('D254 owner C: the check is as of the posting day: a letter posted before the payment needs no reason', () => {
  const w = world('post-before-payment');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  w.setNow('2026-10-13');
  payInFull(w, documentOf(w, runId), '2026-10-12', 'pay');
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'c-3' }), 'posted the day before the payment');
  assert.deepEqual(res.changedItems, []);
  assert.equal(res.reason, null);
  assert.equal(
    count(w, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action LIKE 'posted_despite_changes:%'", w.workspaceId),
    0,
    'nothing was overridden',
  );
});

test('D254 owner C, the race: a payment recorded between the first check and the write refuses the posting under the write lock', () => {
  const w = world('post-changed-race');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const documentId = documentOf(w, runId);
  w.setNow('2026-10-13');
  const store = w.store;
  const original = store.rememberIdempotent.bind(store);
  let raced = false;
  store.rememberIdempotent = (workspaceId, key, verb, compute) => {
    if (verb === VERB && !raced) {
      raced = true;
      payInFull(w, documentId, '2026-10-11', 'race-pay');
    }
    return original(workspaceId, key, verb, compute);
  };
  const before = postings(w);
  const res = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', idempotencyKey: 'p-race' });
  store.rememberIdempotent = original;
  assert.equal(raced, true, 'premise: the window was reached');
  assert.equal(res.error, 'changed_since_issue', JSON.stringify(res));
  assert.deepEqual(res.changedItems, [{ documentId, reason: 'paid' }]);
  assert.equal(postings(w), before, 'no posting row');
  assert.equal(sentItems(w, runId), 0, 'the letter is not stamped sent');
});

test('D254 owner A: a letter posted and then also emailed names both days in its history', () => {
  const w = world('post-both', { customers: 2 });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const first = w.customerIds[0];
  w.deps.emailRelay = {
    send: (m) => {
      if (m.to === 'debitor1@kunde.example') {
        w.setNow('2026-10-11');
        asSeparateRequest(() => must(post(w, { runId, debtorId: first, postedOn: '2026-10-11', idempotencyKey: 'p-wire' }), 'post while on the wire')); // a second request (D269)
        w.setNow('2026-10-12');
      }
      return { ok: true, messageId: `m-${m.to}` };
    },
  };
  must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  const view = runOf(w, runId);
  const g1 = view.debtors.find((g) => g.debtorId === first);
  assert.deepEqual([g1.postedOn, g1.emailedOn], ['2026-10-11', '2026-10-12'], 'per Post versandt am 11.10., E-Mail zugestellt am 12.10.');
  assert.equal(view.items.find((i) => i.debtorId === first).emailedOn, '2026-10-12');
  const g2 = view.debtors.find((g) => g.debtorId === w.customerIds[1]);
  assert.deepEqual([g2.postedOn, g2.emailedOn], [null, '2026-10-12'], 'an ordinary email');
});

test('D254 owner A: a posted letter whose email never left names no email day', () => {
  const w = world('post-no-email');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  throwingSend(w, runId, 's');
  w.setNow('2026-10-12');
  must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'p' }), 'post');
  const g = runOf(w, runId).debtors[0];
  assert.deepEqual([g.postedOn, g.emailedOn], ['2026-10-11', null], 'the email outcome is unknown: no day is claimed');
});

test('D254 critic r2 minor 5: the posting\'s today follows the book\'s time.zone, not a fixed Europe/Zurich', () => {
  const w = world('post-zone');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  setSetting(w, 'time.zone', 'UTC', 'tz');
  // 23:30 UTC on 14.10 is the 15th in Zurich, but this book cuts its days in UTC: today is the 14th.
  w.deps.clock.now = () => '2026-10-14T23:30:00.000Z';
  const later = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-15', idempotencyKey: 'z-0' });
  assert.equal(later.error, 'invalid_input');
  assert.equal(later.today, '2026-10-14');
  const res = must(post(w, { runId, debtorId: w.customerId, idempotencyKey: 'z-1' }), 'default day');
  assert.equal(res.postedOn, '2026-10-14');
  assert.equal(must(call(w.deps, 'get_dunning_config', { workspaceId: w.workspaceId }), 'config').settings.timeZone, 'UTC', 'the Studio reads the zone from the config');
});

/**
 * Critic r2 minor 5, the interest anchor: a first reminder EMAILED at 22:30 UTC on 14.10 (00:30 on 15.10 in Zurich).
 * Under `dunning.interest_from = first_reminder` and `dunning.interest_first_reminder = sent` its dispatch day is the
 * anchor. Before this fix the UTC day (14.10) was taken for an email and the local day for a posting; now both read the
 * book's zone, so under the default Europe/Zurich interest starts one day later (16.10, not 15.10) for an email sent
 * just after local midnight.
 */
function emailedAfterMidnight(name, zone) {
  const w = world(name);
  setSetting(w, 'dunning.interest_from', 'first_reminder', 'from');
  setSetting(w, 'dunning.interest_first_reminder', 'sent', 'which');
  if (zone !== undefined) setSetting(w, 'time.zone', zone, 'tz');
  w.setNow('2026-10-10');
  const first = proposeAndIssue(w, 'l1');
  w.deps.clock.now = () => '2026-10-14T22:30:00.000Z';
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId: first, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  w.deps.clock.now = () => dayIso('2026-11-10');
  return runOf(w, proposeAndIssue(w, 'l2')).items[0];
}

test('D254 critic r2 minor 5: the interest anchor of an emailed first reminder is its day in the book\'s zone (Europe/Zurich by default)', () => {
  const zurich = emailedAfterMidnight('interest-zurich');
  assert.equal(zurich.level, 2);
  assert.equal(zurich.interestFrom, '2026-10-16', 'emailed at 00:30 on 15.10 in Zurich: the anchor is 15.10, interest from 16.10');
  assert.equal(zurich.interestDays, 26);
  const utc = emailedAfterMidnight('interest-utc', 'UTC');
  assert.equal(utc.interestFrom, '2026-10-15', 'a book that cuts its days in UTC keeps the UTC day');
  assert.equal(utc.interestDays, 27);
});

test('D254 critic r2 minor 3: the approval card says what happens to an email already on the wire', async () => {
  const { CONSEQUENCE_FOR_VERB } = await import('../../dist/core/agent/consequences.js');
  const card = CONSEQUENCE_FOR_VERB.mark_dunning_letter_posted;
  assert.doesNotMatch(card.en, /never emailed as well/);
  assert.doesNotMatch(card['de-CH'], /nicht zusätzlich per E-Mail/);
  assert.match(card.en, /email/i);
  assert.match(card.en, /reason/i, 'a changed letter needs a reason (owner C)');
  assert.match(card['de-CH'], /Begründung/);
  for (const text of [card.en, card['de-CH']]) assert.doesNotMatch(text, EM_DASH);
  assert.doesNotMatch(card['de-CH'], /ß/);
});

/**
 * D254, the owner's answer of 28.11.2026 ("the posting day and the forecast's calendar day follow the book's own
 * `time.zone`"): the send's "changed since issue" check, and the run view's warning the Studio reads before a manual
 * mail or a posting, are as of the book's calendar day, the day a posting of the same letter is checked on. 22:30 UTC
 * on 14.10 is 00:30 on 15.10 in Zurich: a payment dated 15.10 is today's in Zurich and tomorrow's in UTC. Under the
 * old UTC cut the default book emailed a letter its customer had already paid.
 */
function paidJustAfterLocalMidnight(name, zone) {
  const w = world(name);
  if (zone !== undefined) setSetting(w, 'time.zone', zone, 'tz');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const documentId = documentOf(w, runId);
  w.setNow('2026-10-15');
  payInFull(w, documentId, '2026-10-15', 'pay');
  w.deps.clock.now = () => '2026-10-14T22:30:00.000Z';
  let relayed = 0;
  w.deps.emailRelay = { send: () => ((relayed += 1), { ok: true, messageId: `m-${name}` }) };
  const view = runOf(w, runId).debtors[0];
  const sent = must(call(w.deps, 'send_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 's' }), 'send');
  delete w.deps.emailRelay;
  return { documentId, view, outcome: sent.outcomes[0], relayed };
}

test('D254 owner (28.11.2026): the send\'s changed-since-issue check and the run view warning use the book\'s time.zone day, not the UTC day', () => {
  const zurich = paidJustAfterLocalMidnight('send-zone-zurich');
  assert.equal(zurich.view.changeReason, 'paid', 'Europe/Zurich (default): today is 15.10, the payment of 15.10 is in, the view warns');
  assert.equal(zurich.relayed, 0, 'a letter paid today in the book\'s calendar is never emailed');
  assert.deepEqual(zurich.outcome.changedItems, [{ documentId: zurich.documentId, reason: 'paid' }], 'the send holds it, naming the payment');
  const utc = paidJustAfterLocalMidnight('send-zone-utc', 'UTC');
  assert.equal(utc.view.changeReason, null, 'UTC: today is still 14.10, the payment of 15.10 is not yet in');
  assert.equal(utc.relayed, 1, 'a book that cuts its days in UTC keeps the UTC day');
  assert.equal(utc.outcome.outcome, 'sent');
});

test('D254 owner (28.11.2026): a posting and the run view on the same instant agree on what changed, in the book\'s zone', () => {
  // The posting's own check is as of its day in the book's zone (posted.ts); the view's today is that day too.
  const w = world('post-view-agree');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const documentId = documentOf(w, runId);
  w.setNow('2026-10-15');
  payInFull(w, documentId, '2026-10-15', 'pay');
  w.deps.clock.now = () => '2026-10-14T22:30:00.000Z';
  const refused = post(w, { runId, debtorId: w.customerId, idempotencyKey: 'agree-1' });
  assert.equal(refused.error, 'changed_since_issue', JSON.stringify(refused));
  assert.equal(refused.postedOn, '2026-10-15', 'the posting defaults to the book\'s day');
  assert.equal(runOf(w, runId).debtors[0].changeReason, 'paid', 'the view the Studio reads before posting says the same');
});

/**
 * D254 critic r3 (minor): the posting's "changed since issue" check judges a reversed fee as of the posting day, by the
 * date of its Storno, as it judges a payment. A letter whose email outcome is unknown (dispatching, so the D174
 * re-freeze never touches it) still demands the fee; the fee is reversed on 13.10. Posted on 12.10 it left before the
 * reversal and needs no reason; posted on 13.10 it did not.
 */
function dispatchingThenFeeReversed(name) {
  const w = world(name, { fee: true });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const item = w.store.db.prepare('SELECT id, demanded_fee_minor FROM dunning_item WHERE workspace_id = ? AND run_id = ?').get(w.workspaceId, runId);
  assert.equal(item.demanded_fee_minor, 2000, 'premise: the letter demands the fee');
  w.store.db.prepare("UPDATE dunning_item SET send_error = 'dispatching' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, item.id);
  w.setNow('2026-10-13');
  must(call(w.deps, 'dunning_fee_reverse', { workspaceId: w.workspaceId, runId, reason: 'Kulanz', idempotencyKey: 'rev' }), 'dunning_fee_reverse');
  assert.equal(runOf(w, runId).items[0].changeSinceIssue, 'fee_reversed', 'premise: today the letter demands a reversed fee');
  return { w, runId, documentId: documentOf(w, runId) };
}

test('D254 critic r3: a letter posted on a day before its fee was reversed needs no reason', () => {
  const { w, runId } = dispatchingThenFeeReversed('fee-before');
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', idempotencyKey: 'fb-1' }), 'posted before the Storno');
  assert.deepEqual(res.changedItems, []);
  assert.equal(res.reason, null);
});

test('D254 critic r3: a letter posted on the day of the fee reversal or later still needs a reason, naming fee_reversed', () => {
  const { w, runId, documentId } = dispatchingThenFeeReversed('fee-after');
  const refused = post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-13', idempotencyKey: 'fa-1' });
  assert.equal(refused.error, 'changed_since_issue', JSON.stringify(refused));
  assert.deepEqual(refused.changedItems, [{ documentId, reason: 'fee_reversed' }]);
});

test('D254 critic r3: a letter posted while its email was on the wire, never settled, is named emailUnsettled; settled or not in flight it is not', () => {
  // The relay threw: the email's outcome is unknown, then the person posts the letter.
  const w = world('unsettled');
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  throwingSend(w, runId, 's');
  w.setNow('2026-10-12');
  must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-11', idempotencyKey: 'p' }), 'post');
  const view = runOf(w, runId);
  assert.deepEqual([view.debtors[0].postedOn, view.debtors[0].emailedOn, view.debtors[0].emailUnsettled], ['2026-10-11', null, true]);
  assert.equal(view.items[0].emailUnsettled, true);

  // Posted while on the wire, and the relay then refused it: a failed dispatch record settles it.
  const r = world('refused-after-posting');
  r.setNow('2026-10-10');
  const run2 = proposeAndIssue(r, 'l1');
  r.deps.emailRelay = {
    send: () => {
      r.setNow('2026-10-11');
      asSeparateRequest(() => must(post(r, { runId: run2, debtorId: r.customerId, postedOn: '2026-10-11', idempotencyKey: 'p-wire' }), 'post while on the wire')); // a second request (D269)
      r.setNow('2026-10-12');
      return { ok: false, reason: 'smtp_down' };
    },
  };
  call(r.deps, 'send_dunning_run', { workspaceId: r.workspaceId, runId: run2, confirmed: true, idempotencyKey: 's' });
  delete r.deps.emailRelay;
  assert.ok(
    count(r, "SELECT COUNT(*) AS n FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND outcome <> 'sent'", r.workspaceId, run2) > 0,
    'premise: the refusal is recorded',
  );
  assert.equal(runOf(r, run2).debtors[0].emailUnsettled, false, 'the refused email settled it');

  // A plain posting with no email on the wire.
  const p = world('posted-plain');
  p.setNow('2026-10-10');
  const run3 = proposeAndIssue(p, 'l1');
  p.setNow('2026-10-12');
  must(post(p, { runId: run3, debtorId: p.customerId, postedOn: '2026-10-11', idempotencyKey: 'p' }), 'post');
  assert.equal(runOf(p, run3).debtors[0].emailUnsettled, false);
});

test('§H-TENANT, critic r3 probe: a posted mirror of this book\'s fee entry inside ANOTHER workspace never reverses the fee for the posting', () => {
  const w = world('fee-tenant', { fee: true });
  w.setNow('2026-10-10');
  const runId = proposeAndIssue(w, 'l1');
  const feeEntryId = w.store.db.prepare('SELECT fee_entry_id AS id FROM dunning_run WHERE workspace_id = ? AND id = ?').get(w.workspaceId, runId).id;
  assert.ok(feeEntryId, 'premise: the run booked its fee');
  const other = must(call(w.deps, 'create_workspace', { name: 'Fremde Treuhand AG', idempotencyKey: 'fee-tenant-other' }), 'other').workspaceId;
  w.store.db.pragma('foreign_keys = OFF');
  w.store.db
    .prepare(
      `INSERT INTO journal_entry (id, workspace_id, date, ref, description, status, reverses_entry_id, source, created_by, created_at)
       VALUES ('je_foreign_mirror', ?, '2026-10-11', NULL, 'Storno', 'posted', ?, 'manual', 'studio', ?)`,
    )
    .run(other, feeEntryId, dayIso('2026-10-11'));
  w.store.db.pragma('foreign_keys = ON');
  w.setNow('2026-10-13');
  const res = must(post(w, { runId, debtorId: w.customerId, postedOn: '2026-10-12', idempotencyKey: 'ft-1' }), 'the posting is accepted');
  assert.deepEqual(res.changedItems, [], 'the other book\'s mirror is never read as this fee\'s reversal');
  assert.equal(res.reason, null);
});
