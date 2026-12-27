/**
 * K0 fix-rule-cancel, the coordinator's ruling of 20.12.2026: `automation.cancel_posted` has THREE values and binds
 * FIVE reversals of a posted document inside a G01 rule firing: the cancel of an issued invoice or credit note
 * (`transition_document`), and the void of a posted vendor bill (`void_vendor_bill`), vendor credit
 * (`void_vendor_credit`) or supplier prepayment (`void_supplier_prepayment`, lane ruling R4).
 *
 *  - `refuse` (default, the owner's Fix row, a D278 exception): the run fails `posted_cancel_not_automatable`,
 *    nothing reverses, nothing is drafted.
 *  - `propose`: NOTHING posts. The rule drafts ONE Vorschlag (A26, drafted as `system`), the run settles ok and names
 *    it (`list_automation_runs.draftedActionId`), and no `*.voided` event fires for an act that did not happen. An
 *    agent cannot release it (no capability, and not on the owner's word either). A PERSON's release posts exactly
 *    one reversal, in that person's name, and the event fires then; a second release writes nothing.
 *  - `allow`: the rule reverses unattended, exactly one reversal.
 *  - A person's direct cancel or void is unaffected under all three values.
 *
 * Measured on rows (journal entries reversing the document's own entry, the run log, the inbox), never on `ok`
 * alone. Synthetic data only: every name and amount invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, workspace } from './support.mjs';

const ok = (res, label = 'result') => {
  assert.equal(res.ok, true, `expected ${label} ok, got ${JSON.stringify(res)}`);
  return res;
};
const asActor = (w, actor) => ({ ...w.deps, actor });
const one = (w, sql, ...args) => w.deps.store.db.prepare(sql).get(...args);

let settingKey = 0;
function setMode(w, mode) {
  if (mode === 'refuse') return; // the default: nothing stored
  settingKey += 1;
  ok(call(asActor(w, 'studio'), 'settings_set', { workspaceId: w.workspaceId, key: 'automation.cancel_posted', value: mode, reason: 'K0 test', idempotencyKey: `mode-${settingKey}` }), 'settings_set');
}

/** A VAT-registered book with a customer and an issued invoice of CHF 1'000.00 net. */
function salesBook(seed) {
  const w = workspace(seed);
  ok(call(w.deps, 'vat_configure', { workspaceId: w.workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat');
  const customer = ok(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'customer', name: 'Beispiel Kunde AG', idempotencyKey: `${seed}-c` }), 'customer').contact.id;
  const invoice = ok(
    call(w.deps, 'create_document', {
      workspaceId: w.workspaceId,
      type: 'invoice',
      contactId: customer,
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${seed}-inv`,
    }),
    'invoice',
  ).document.id;
  ok(call(w.deps, 'transition_document', { workspaceId: w.workspaceId, documentId: invoice, to: 'issued', idempotencyKey: `${seed}-inv-iss` }), 'issue');
  return { w, invoice };
}

/** A book with one posted vendor bill of CHF 500.00 (no VAT) on 6500. */
function purchaseBook(seed) {
  const w = workspace(seed);
  const vendor = ok(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'vendor', name: 'Beispiel Lieferant GmbH', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const bill = ok(
    call(w.deps, 'create_vendor_bill', {
      workspaceId: w.workspaceId,
      vendorId: vendor,
      billDate: '2026-03-05',
      amountMinor: 50000,
      amountIsGross: false,
      taxCode: 'none',
      expenseAccountId: w.accId('6500'),
      idempotencyKey: `${seed}-bill`,
    }),
    'bill',
  ).vendorBillId;
  ok(call(w.deps, 'post_vendor_bill', { workspaceId: w.workspaceId, vendorBillId: bill, idempotencyKey: `${seed}-bill-post` }), 'post bill');
  return { w, bill };
}

/** The four reversals the setting binds, each with how a rule names it and how the rows read. */
const TARGETS = {
  invoice: () => {
    const { w, invoice } = salesBook('inv');
    return {
      w,
      tool: 'transition_document',
      template: { documentId: invoice, to: 'cancelled' },
      direct: (key) => call(asActor(w, 'studio'), 'transition_document', { workspaceId: w.workspaceId, documentId: invoice, to: 'cancelled', idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, invoice).status,
      reversedStatus: 'cancelled',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, invoice).n,
    };
  },
  credit_note: () => {
    const { w, invoice } = salesBook('cn');
    const credit = ok(call(w.deps, 'create_credit_note', { workspaceId: w.workspaceId, fromInvoiceId: invoice, idempotencyKey: 'cn-cn' }), 'credit note').document.id;
    ok(call(w.deps, 'issue_credit_note', { workspaceId: w.workspaceId, creditNoteId: credit, idempotencyKey: 'cn-cni' }), 'issue credit note');
    return {
      w,
      tool: 'transition_document',
      template: { documentId: credit, to: 'cancelled' },
      direct: (key) => call(asActor(w, 'studio'), 'transition_document', { workspaceId: w.workspaceId, documentId: credit, to: 'cancelled', idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, credit).status,
      reversedStatus: 'cancelled',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, credit).n,
    };
  },
  vendor_bill: () => {
    const { w, bill } = purchaseBook('vb');
    return {
      w,
      tool: 'void_vendor_bill',
      template: { vendorBillId: bill },
      voidedEvent: 'vendor_bill.voided',
      direct: (key) => call(asActor(w, 'studio'), 'void_vendor_bill', { workspaceId: w.workspaceId, vendorBillId: bill, idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM vendor_bill WHERE workspace_id = ? AND id = ?', w.workspaceId, bill).status,
      reversedStatus: 'void',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT entry_id FROM vendor_bill WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, bill).n,
    };
  },
  // D340 (bills-fix): the one-step correction reverses a posted bill too, so the same setting binds the whole act.
  vendor_bill_correct: () => {
    const { w, bill } = purchaseBook('vf');
    ok(call(asActor(w, 'studio'), 'settings_set', { workspaceId: w.workspaceId, key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: 'vf-on' }), 'correct on');
    return {
      w,
      tool: 'correct_vendor_bill',
      template: { vendorBillId: bill },
      direct: (key) => call(asActor(w, 'studio'), 'correct_vendor_bill', { workspaceId: w.workspaceId, vendorBillId: bill, idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM vendor_bill WHERE workspace_id = ? AND id = ?', w.workspaceId, bill).status,
      reversedStatus: 'void',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT entry_id FROM vendor_bill WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, bill).n,
    };
  },
  vendor_credit: () => {
    const { w, bill } = purchaseBook('vc');
    const credit = ok(call(w.deps, 'create_vendor_credit', { workspaceId: w.workspaceId, creditDate: '2026-03-10', amountMinor: 10000, correctsBillId: bill, idempotencyKey: 'vc-c' }), 'vendor credit').vendorCreditId;
    ok(call(w.deps, 'post_vendor_credit', { workspaceId: w.workspaceId, vendorCreditId: credit, idempotencyKey: 'vc-cp' }), 'post vendor credit');
    return {
      w,
      tool: 'void_vendor_credit',
      template: { vendorCreditId: credit },
      voidedEvent: 'vendor_credit.voided',
      direct: (key) => call(asActor(w, 'studio'), 'void_vendor_credit', { workspaceId: w.workspaceId, vendorCreditId: credit, idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM vendor_credit WHERE workspace_id = ? AND id = ?', w.workspaceId, credit).status,
      reversedStatus: 'void',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT entry_id FROM vendor_credit WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, credit).n,
    };
  },
  // Lane ruling R4 (D306: the same class of act gets the same setting): a supplier prepayment is posted when recorded.
  supplier_prepayment: () => {
    const w = workspace('sp');
    // The shipped KMU chart has no prepayment account (A39 D178 point 1): the book adds 1190 first.
    ok(call(w.deps, 'create_account', { workspaceId: w.workspaceId, number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'sp-1190' }), '1190');
    const vendor = ok(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'vendor', name: 'Beispiel Werkstatt GmbH', idempotencyKey: 'sp-v' }), 'vendor').contact.id;
    const prepayment = ok(
      call(w.deps, 'create_supplier_prepayment', { workspaceId: w.workspaceId, vendorId: vendor, amountMinor: 30000, date: '2026-03-02', bankAccountId: w.accId('1020'), idempotencyKey: 'sp-p' }),
      'prepayment',
    ).supplierPrepaymentId;
    return {
      w,
      tool: 'void_supplier_prepayment',
      template: { supplierPrepaymentId: prepayment },
      direct: (key) => call(asActor(w, 'studio'), 'void_supplier_prepayment', { workspaceId: w.workspaceId, supplierPrepaymentId: prepayment, idempotencyKey: key }),
      status: () => one(w, 'SELECT status FROM supplier_prepayment WHERE workspace_id = ? AND id = ?', w.workspaceId, prepayment).status,
      reversedStatus: 'void',
      reversals: () =>
        one(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT entry_id FROM supplier_prepayment WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, prepayment).n,
    };
  },
};

/** A rule that reverses the target the moment any contact is created, fired once. Returns the rule id. */
function fireRule(t, seed) {
  const ruleId = defineRule(t.w.deps, t.w.workspaceId, { name: 'Nachts stornieren', event: 'contact.created', tool: t.tool, template: t.template }, `${seed}-rule`);
  ok(call(t.w.deps, 'create_contact', { workspaceId: t.w.workspaceId, partyRole: 'customer', name: 'Auslöser AG', idempotencyKey: `${seed}-trigger` }), 'trigger');
  return ruleId;
}
const runsOf = (t, ruleId) =>
  t.w.deps.store.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ? AND rule_id = ?').all(t.w.workspaceId, ruleId).map((r) => ({ ...r }));
const inbox = (t) =>
  t.w.deps.store.db.prepare('SELECT id, actor, action_tool, status, resolved_by FROM agent_action WHERE workspace_id = ? AND action_tool = ?').all(t.w.workspaceId, t.tool).map((r) => ({ ...r }));

for (const [name, make] of Object.entries(TARGETS)) {
  test(`${name}: refuse (default) fails the run posted_cancel_not_automatable, reverses nothing, drafts nothing`, () => {
    const t = make();
    const ruleId = fireRule(t, `${name}-r`);
    assert.deepEqual(runsOf(t, ruleId), [{ status: 'failed', error_code: 'posted_cancel_not_automatable' }]);
    assert.equal(t.reversals(), 0);
    assert.notEqual(t.status(), t.reversedStatus);
    assert.deepEqual(inbox(t), []);
    t.w.deps.store.close();
  });

  test(`${name}: allow reverses unattended, exactly once`, () => {
    const t = make();
    setMode(t.w, 'allow');
    const ruleId = fireRule(t, `${name}-a`);
    assert.deepEqual(runsOf(t, ruleId), [{ status: 'ok', error_code: null }]);
    assert.equal(t.reversals(), 1);
    assert.equal(t.status(), t.reversedStatus);
    assert.deepEqual(inbox(t), []);
    t.w.deps.store.close();
  });

  test(`${name}: propose posts nothing until a person releases; an agent cannot release; the release reverses once`, () => {
    const t = make();
    setMode(t.w, 'propose');
    // A second rule listens for the void event: it must not fire for a void that only waits for a release.
    const listener =
      t.voidedEvent === undefined
        ? null
        : defineRule(
            t.w.deps,
            t.w.workspaceId,
            // The listener's own act fails not_found (an invented id), so it only leaves its run row behind.
            t.tool === 'void_vendor_bill'
              ? { name: 'Hört zu', event: t.voidedEvent, tool: 'void_vendor_credit', template: { vendorCreditId: 'gibt-es-nicht' } }
              : { name: 'Hört zu', event: t.voidedEvent, tool: 'void_vendor_bill', template: { vendorBillId: 'gibt-es-nicht' } },
            `${name}-listen`,
          );
    const ruleId = fireRule(t, `${name}-p`);

    // The run settles ok and names its Vorschlag; NOTHING posted, nothing moved.
    assert.deepEqual(runsOf(t, ruleId), [{ status: 'ok', error_code: null }]);
    assert.equal(t.reversals(), 0, 'no reversal before a person releases');
    assert.notEqual(t.status(), t.reversedStatus);
    const drafted = inbox(t);
    assert.equal(drafted.length, 1, JSON.stringify(drafted));
    assert.equal(drafted[0].actor, 'system');
    assert.equal(drafted[0].status, 'pending');
    const actionId = drafted[0].id;
    const listed = ok(call(asActor(t.w, 'studio'), 'list_automation_runs', { workspaceId: t.w.workspaceId, ruleId }), 'list runs');
    assert.equal(listed.runs[0].draftedActionId, actionId);
    if (listener !== null) assert.deepEqual(runsOf(t, listener), [], 'no void event for a Vorschlag');

    // An agent cannot release it: not by its own capability, and not on the owner's word either.
    const plain = call(asActor(t.w, 'agent'), 'approve_drafted_action', { workspaceId: t.w.workspaceId, actionId });
    assert.equal(plain.ok, false, JSON.stringify(plain));
    ok(call(asActor(t.w, 'studio'), 'settings_set', { workspaceId: t.w.workspaceId, key: 'agent.approve_on_owner_word', value: 'on', reason: 'K0 test', idempotencyKey: `${name}-word` }), 'owner word on');
    const onWord = call(asActor(t.w, 'agent'), 'approve_drafted_action', {
      workspaceId: t.w.workspaceId,
      actionId,
      ownerWord: { quote: 'Ja, storniere das bitte.', saidAt: '2026-07-16T00:00:00Z' },
    });
    assert.equal(onWord.ok, false, JSON.stringify(onWord));
    assert.equal(onWord.error, 'cannot_self_approve');
    assert.equal(onWord.reason, 'person_only');
    assert.equal(t.reversals(), 0, 'no reversal after the agent tried');
    assert.equal(inbox(t)[0].status, 'pending');

    // A person releases: exactly one reversal, in that person's name; the void event fires now.
    const released = ok(call(asActor(t.w, 'studio'), 'approve_drafted_action', { workspaceId: t.w.workspaceId, actionId }), 'release');
    assert.equal(released.status, 'executed');
    assert.equal(t.reversals(), 1);
    assert.equal(t.status(), t.reversedStatus);
    assert.equal(inbox(t)[0].resolved_by, 'studio');
    if (listener !== null) assert.equal(runsOf(t, listener).length, 1, 'the release emits the void event once');

    // A second release (a double click, a replay) writes nothing.
    ok(call(asActor(t.w, 'studio'), 'approve_drafted_action', { workspaceId: t.w.workspaceId, actionId }), 'release again');
    assert.equal(t.reversals(), 1, 'idempotent on replay of the release');
    assert.equal(inbox(t).length, 1);
    t.w.deps.store.close();
  });

  // K0 re-critic R2-L1: what a person approves is what runs. The Vorschlag carries the status the rule saw; a release
  // after the document moved refuses status_changed, reverses nothing more and stays pending (the person rejects it).
  test(`${name}: propose: a release after the document moved refuses status_changed and stays in the inbox`, () => {
    const t = make();
    setMode(t.w, 'propose');
    fireRule(t, `${name}-moved`);
    const [{ id }] = inbox(t);
    const stored = JSON.parse(one(t.w, 'SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ?', t.w.workspaceId, id).payload_json);
    assert.equal(stored.expectStatus, t.status(), 'the Vorschlag pins the status it was drafted on');
    ok(t.direct(`${name}-moved-direct`), 'a person reverses it directly');
    const late = call(asActor(t.w, 'studio'), 'approve_drafted_action', { workspaceId: t.w.workspaceId, actionId: id });
    assert.equal(late.ok, false, JSON.stringify(late));
    assert.equal(late.error, 'status_changed', JSON.stringify(late));
    assert.equal(late.expected, stored.expectStatus);
    assert.equal(late.current, t.reversedStatus);
    assert.equal(t.reversals(), 1, 'one reversal, the person\'s own');
    assert.equal(inbox(t)[0].status, 'pending', 'refused, not withdrawn: the person rejects it');
    ok(call(asActor(t.w, 'studio'), 'reject_drafted_action', { workspaceId: t.w.workspaceId, actionId: id }), 'reject');
    t.w.deps.store.close();
  });

  for (const mode of ['refuse', 'propose', 'allow']) {
    test(`${name}: a person's direct reversal is unaffected under ${mode}`, () => {
      const t = make();
      setMode(t.w, mode);
      ok(t.direct(`${name}-${mode}-direct`), 'direct reversal');
      assert.equal(t.reversals(), 1);
      assert.equal(t.status(), t.reversedStatus);
      assert.deepEqual(inbox(t), []);
      t.w.deps.store.close();
    });
  }
}

test('propose: a person who cancelled directly meanwhile leaves the Vorschlag unreleasable, never a second reversal', () => {
  const t = TARGETS.invoice();
  setMode(t.w, 'propose');
  fireRule(t, 'race');
  const [{ id }] = inbox(t);
  ok(t.direct('race-direct'), 'direct cancel');
  const late = call(asActor(t.w, 'studio'), 'approve_drafted_action', { workspaceId: t.w.workspaceId, actionId: id });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(t.reversals(), 1, 'one reversal, the person\'s own');
  t.w.deps.store.close();
});

test('R2-L1: a cancel Vorschlag drafted on a partly paid invoice refuses its release after a further payment (same status)', () => {
  const t = TARGETS.invoice();
  const { w } = t;
  const doc = one(w, 'SELECT id, contact_id FROM document WHERE workspace_id = ? AND type = ?', w.workspaceId, 'invoice');
  const pay = (amountMinor, key) =>
    ok(
      call(asActor(w, 'studio'), 'record_payment', {
        workspaceId: w.workspaceId, direction: 'incoming', date: '2026-07-16', amountMinor, bankAccountId: w.accId('1020'),
        counterpartyId: doc.contact_id, allocations: [{ documentId: doc.id, amountMinor }], intent: 'post_payment', idempotencyKey: key,
      }),
      'payment',
    );
  pay(30000, 'pp-1');
  assert.equal(t.status(), 'partially_paid');
  setMode(w, 'propose');
  fireRule(t, 'pp');
  const [{ id }] = inbox(t);
  const stored = JSON.parse(one(w, 'SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ?', w.workspaceId, id).payload_json);
  assert.equal(stored.expectStatus, 'partially_paid');
  assert.equal(stored.expectSettledMinor, 30000);
  pay(20000, 'pp-2');
  assert.equal(t.status(), 'partially_paid', 'the status did not move; the amount did');
  const late = call(asActor(w, 'studio'), 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: id });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(late.error, 'status_changed');
  assert.equal(late.expectedSettledMinor, 30000);
  assert.equal(late.settledMinor, 50000);
  assert.equal(t.reversals(), 0);
  assert.equal(inbox(t)[0].status, 'pending');
  w.deps.store.close();
});

test('R2-L1: a void Vorschlag for a supplier credit refuses its release after the credit was set off meanwhile', () => {
  const t = TARGETS.vendor_credit();
  const { w } = t;
  setMode(w, 'propose');
  fireRule(t, 'vcs');
  const [{ id }] = inbox(t);
  const credit = one(w, 'SELECT id, corrects_bill_id FROM vendor_credit WHERE workspace_id = ?', w.workspaceId);
  const stored = JSON.parse(one(w, 'SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ?', w.workspaceId, id).payload_json);
  assert.equal(stored.expectStatus, 'posted');
  assert.equal(stored.expectSettledMinor, 0);
  ok(
    call(asActor(w, 'studio'), 'apply_vendor_credit', {
      workspaceId: w.workspaceId, vendorCreditId: credit.id, applications: [{ vendorBillId: credit.corrects_bill_id, amountMinor: 4000 }], idempotencyKey: 'vcs-apply',
    }),
    'set-off',
  );
  const late = call(asActor(w, 'studio'), 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: id });
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal(late.error, 'status_changed');
  assert.equal(late.settledMinor, 4000);
  assert.equal(t.reversals(), 0);
  assert.equal(t.status(), 'posted');
  w.deps.store.close();
});

test('R2-L1: a stated expectation that still holds changes nothing, and a malformed one is invalid_input', () => {
  const t = TARGETS.invoice();
  const { w } = t;
  const doc = one(w, 'SELECT id FROM document WHERE workspace_id = ? AND type = ?', w.workspaceId, 'invoice');
  const bad = call(asActor(w, 'studio'), 'transition_document', { workspaceId: w.workspaceId, documentId: doc.id, to: 'cancelled', expectSettledMinor: -1, idempotencyKey: 'ex-bad' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_input');
  ok(call(asActor(w, 'studio'), 'transition_document', { workspaceId: w.workspaceId, documentId: doc.id, to: 'cancelled', expectStatus: 'issued', expectSettledMinor: 0, idempotencyKey: 'ex-ok' }), 'cancel as expected');
  assert.equal(t.status(), 'cancelled');
  assert.equal(t.reversals(), 1);
  w.deps.store.close();
});

test('an unknown stored value fails closed: the rule is refused', () => {
  const t = TARGETS.invoice();
  t.w.deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'automation.cancel_posted', '\"vielleicht\"', '2026-07-16T00:00:00Z', 'studio')")
    .run(t.w.workspaceId);
  const ruleId = fireRule(t, 'unknown');
  assert.equal(runsOf(t, ruleId)[0]?.error_code, 'posted_cancel_not_automatable');
  assert.equal(t.reversals(), 0);
  t.w.deps.store.close();
});
