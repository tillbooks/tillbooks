/**
 * `vat_mark_paid` (owner, 23.12.2026: «Yes, one click»): a MWST period is marked as paid while a person's word stands, and only
 * then. The word ends when it is taken back or when the booking it names is reversed. TILL matches nothing and guesses nothing.
 * The cases of all earlier critics are here with what the small rule answers. Synthetic by construction, in-memory books.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { must, world } from './paid-world.mjs';

const Q = ['2026-Q1', '2026-Q2', '2026-Q3'];

test('a payment of exactly the sum marks nothing; one word does, and says who, when and the sum of that moment', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  const paid = w.pay('2026-05-20', 40500);
  w.file(...Q);
  assert.deepEqual(w.marked(...Q), []);
  assert.deepEqual([w.of('2026-Q1').asks, w.of('2026-Q1').canMark, w.of('2026-Q1').statement], [true, true, null]);
  const r = must(w.mark('2026-Q1', { entryId: paid, reason: ' E-Banking ' }));
  assert.deepEqual([r.period, r.older, r.payment.marked, r.payment.asks], ['2026-Q1', [], true, false]);
  const { at, ...said } = w.of('2026-Q1').statement;
  assert.deepEqual(said, { statementId: r.statementId, entryId: paid, netMinor: 40500, reason: 'E-Banking', by: 'studio', who: { kind: 'studio', name: null } });
  assert.match(at, /^2026-12-23T/);
  assert.deepEqual(w.marked(...Q), ['2026-Q1']);
});

test('any ended period can be marked: not filed, the old system\'s, with nothing to pay, a credit, a return without a sum', () => {
  const w = world();
  w.buy('2026-05-10', 100000);
  for (const p of ['2024-Q2', '2025-Q4', ...Q]) must(w.mark(p), p);
  assert.deepEqual(w.rows().map((r) => r.net_minor), [0, 0, 0, -8100, 0]);
  const ist = world({ timing: 'ist' });
  ist.sale('2026-02-10', 500000);
  must(ist.mark('2026-Q1'));
  assert.equal(ist.of('2026-Q1').statement.netMinor, null);
  const saldo = world({ method: 'saldo' });
  must(saldo.mark('2026-H1'));
  assert.equal(saldo.mark('2026-Q1').error, 'not_a_filing_period');
});

test('refusals write nothing: running or future, marked already, not marked, unknown labels, bookings and statements', () => {
  const w = world();
  const no = (r, error) => assert.equal(r.error, error, JSON.stringify(r));
  no(w.mark('2026-Q4'), 'period_not_ended');
  no(w.mark('2027-Q1'), 'period_not_ended');
  no(w.mark('2026-13'), 'invalid_period');
  no(w.mark('2026-Q1', { paid: false }), 'not_marked');
  no(w.mark('2026-Q1', { entryId: 'nothing' }), 'entry_not_found');
  no(w.mark('2026-Q1', { entryId: '' }), 'invalid_input');
  no(w.mark('2026-Q1', { paid: 'yes' }), 'invalid_input');
  no(w.mark('2026-Q1', { paid: false, entryId: 'x' }), 'invalid_input');
  no(w.mark('2026-Q1', { paid: false, takeBack: 'x' }), 'invalid_input');
  no(w.mark('2026-Q2', { takeBack: 'x', older: ['2026-Q1'] }), 'invalid_input');
  no(w.mark('2026-Q1', { takeBack: 'x' }), 'statement_not_found');
  no(w.mark('2026-Q1', { reason: 'x'.repeat(201) }), 'invalid_input');
  no(w.mark('2026-Q2', { older: ['2026-Q3'] }), 'invalid_input');
  no(w.mark('2026-Q2', { older: ['2026-Q2'] }), 'invalid_input');
  no(w.mark('2026-Q2', { older: ['2026-H1'] }), 'not_a_filing_period');
  no(w.mark('2026-Q2', { older: ['2026-Q1', '2026-Q1'] }), 'invalid_input');
  no(w.mark('2026-Q2', { idempotencyKey: '' }), 'invalid_input');
  assert.equal(w.rows().length, 0);
  must(w.mark('2026-Q1'));
  no(w.mark('2026-Q1'), 'already_marked');
  assert.equal(w.rows().length, 1);
  no(world({ method: 'none' }).mark('2026-Q1'), 'not_a_filing_period');
});

test('the word ends when the booking it names is reversed, and never comes back: not with a Storno of the Storno, not with an older word', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  const paid = w.book('2026-05-20', [['2200', 40500], ['1020', -40495], ['3200', -5]]);
  must(w.mark('2026-Q1', { entryId: paid }));
  const back = w.storno(paid, '2026-05-22');
  assert.deepEqual([w.marked('2026-Q1'), w.waiting()[0]], [[], '2026-Q1']);
  w.storno(back, '2026-05-23');
  assert.deepEqual(w.marked('2026-Q1'), [], 'the payment stands again, the word does not');
  assert.equal(w.mark('2026-Q1', { entryId: paid }).error, 'entry_not_standing');
  const anew = w.pay('2026-05-24', 40500);
  must(w.mark('2026-Q1', { entryId: anew }));
  assert.equal(must(w.mark('2026-Q1', { paid: false })).payment.marked, false);
  assert.deepEqual(w.marked('2026-Q1'), [], 'no older word returns');
  must(w.mark('2026-Q1'));
  assert.deepEqual(w.marked('2026-Q1'), ['2026-Q1']);
});

test('nothing else ends it: money back, a payment moved to an expense, another Storno, a later booking, a filing, a settlement (the price, by decision)', () => {
  const later = {
    'money back': (w) => w.book('2026-06-01', [['1020', 40500], ['2200', -40500]]),
    'money back less a fee, on 1170': (w) => w.book('2026-06-01', [['1020', 40000], ['6900', 500], ['1170', -40500]]),
    'moved to 8900': (w) => w.book('2026-06-01', [['8900', 40500], ['2200', -40500]]),
    'the Storno of a payment nobody named': (w, paid) => w.storno(paid, '2026-06-01'),
    'a late sale': (w) => w.sale('2026-03-30', 100000),
    'the filing and the settlement': (w) => { w.file('2026-Q1'); must(w.call('vat_settlement_post', { period: '2026-Q1', idempotencyKey: 's' })); },
  };
  for (const [label, act] of Object.entries(later)) {
    const w = world();
    w.sale('2026-02-10', 500000);
    const paid = w.pay('2026-05-20', 40500);
    must(w.mark('2026-Q1'));
    act(w, paid);
    assert.deepEqual([w.marked('2026-Q1'), w.of('2026-Q1').statement.netMinor], [['2026-Q1'], 40500], label);
  }
});

test('nothing else makes it: not a settlement, not the signed checklist item, not a word for another quarter of the same sum', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 500000);
  w.file('2026-Q1', '2026-Q2');
  must(w.call('vat_settlement_post', { period: '2026-Q1', idempotencyKey: 's' }));
  const paid = w.pay('2026-07-20', 40500, '2201');
  const run = must(w.call('checklist_start', { templateId: 'vat_period', period: '2026-Q1', idempotencyKey: 'run' }));
  const runId = run.runId ?? run.run?.runId;
  const { itemId } = must(w.call('checklist_get', { runId })).items.find((i) => i.signoffKind === 'settlement_booked');
  must(w.call('checklist_item_complete', { runId, itemId, evidence: { kind: 'signoff', ref: paid }, idempotencyKey: 'sign' }), 'sign');
  assert.deepEqual(w.marked(...Q), []);
  must(w.mark('2026-Q2', { entryId: paid }));
  assert.deepEqual(w.marked(...Q), ['2026-Q2']);
});

test('one word for older quarters: a row and an audit line each, a marked one keeps its own word, nothing is booked', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 200000);
  w.file(...Q);
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const audits = () => w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_kind = 'vat_paid_mark'").get().n;
  const [e, a] = [entries(), audits()];
  const own = must(w.mark('2026-Q2')).statementId;
  assert.deepEqual(w.of('2026-Q3').olderUnmarked, ['2026-Q1']);
  const r = must(w.mark('2026-Q3', { older: ['2026-Q2', '2026-Q1'] }));
  assert.deepEqual([r.older, w.marked(...Q)], [['2026-Q1'], Q]);
  assert.deepEqual(w.rows().map((m) => [m.period_label, m.net_minor, m.said_with]), [['2026-Q2', 16200, null], ['2026-Q3', 0, null], ['2026-Q1', 40500, r.statementId]]);
  assert.deepEqual([entries(), audits()], [e, a + 3]);
  assert.equal(w.of('2026-Q2').statement.statementId, own);
});

test('taking back: a whole statement, or one quarter of it, and never a word somebody else said since', () => {
  const said = () => {
    const w = world();
    w.file(...Q);
    return { w, id: must(w.mark('2026-Q3', { older: ['2026-Q1', '2026-Q2'] })).statementId };
  };
  const whole = said();
  const back = must(whole.w.mark('2026-Q3', { takeBack: whole.id }));
  assert.deepEqual([back.older, whole.w.marked(...Q), whole.w.of('2026-Q3').asks], [['2026-Q1', '2026-Q2'], [], true]);
  assert.equal(whole.w.mark('2026-Q3', { takeBack: whole.id }).error, 'already_taken_back');
  // One quarter alone, said anew by itself: the statement then takes back only what is still its own.
  const { w, id } = said();
  must(w.mark('2026-Q1', { paid: false }));
  assert.deepEqual(w.marked(...Q), ['2026-Q2', '2026-Q3']);
  const anew = must(w.mark('2026-Q1')).statementId;
  assert.equal(w.mark('2026-Q1', { takeBack: id }).error, 'statement_not_found', 'a statement is named with its own quarter');
  assert.equal(w.rows().find((m) => m.said_with === id && m.period_label === '2026-Q1').action, 'paid');
  must(w.mark('2026-Q3', { takeBack: id }));
  assert.deepEqual([w.marked(...Q), w.of('2026-Q1').statement.statementId], [['2026-Q1'], anew]);
  // The first quarter of the statement taken back alone: the rest can still go as one.
  const third = said();
  must(third.w.mark('2026-Q3', { paid: false }));
  must(third.w.mark('2026-Q3', { takeBack: third.id }));
  assert.deepEqual(third.w.marked(...Q), []);
});

test('§H-IDEMPOTENT on rows: a repeated key writes nothing and answers the same, for another request it refuses', () => {
  const w = world();
  w.file(...Q);
  for (const [more, other] of [[{ older: ['2026-Q1'] }, { older: [] }], [{ paid: false }, { paid: true }]]) {
    const call = (m) => w.mark('2026-Q3', { idempotencyKey: `same-${JSON.stringify(more)}`, ...m });
    const first = must(call(more));
    const rows = w.rows().length;
    assert.deepEqual(call(more), first);
    assert.equal(call({ ...more, ...other }).error, 'idempotency_key_conflict');
    assert.equal(call({ ...more, reason: 'anders' }).error, 'idempotency_key_conflict');
    assert.equal(w.rows().length, rows);
  }
  const id = must(w.mark('2026-Q2')).statementId;
  const back = must(w.mark('2026-Q2', { takeBack: id, idempotencyKey: 'back' }));
  must(w.mark('2026-Q2'));
  assert.deepEqual(w.mark('2026-Q2', { takeBack: id, idempotencyKey: 'back' }), back);
  assert.deepEqual(w.marked('2026-Q2'), ['2026-Q2'], 'the replay withdraws no newer word');
});

test('append-only: no row is edited or deleted, and a row is withdrawn once', () => {
  const w = world();
  const id = must(w.mark('2026-Q1')).statementId;
  must(w.mark('2026-Q1', { paid: false }));
  for (const sql of ["UPDATE vat_paid_mark SET action = 'paid'", 'DELETE FROM vat_paid_mark']) assert.throws(() => w.store.db.exec(sql), /append_only/);
  assert.throws(() => w.store.db.prepare("INSERT INTO vat_paid_mark (id, workspace_id, period_label, action, withdraws, request, idempotency_key, actor, recorded_at) VALUES ('x', ?, '2026-Q1', 'withdrawn', ?, '', 'x', 'studio', '')").run(w.workspaceId, id), /UNIQUE/);
  assert.deepEqual(w.rows().map((r) => r.action), ['paid', 'withdrawn']);
});

test('§H-TENANT: no booking, word, key or Storno of another book reaches this one', () => {
  const a = world();
  const b = world({ store: a.store, ids: a.ids, name: 'Zweite Muster AG' });
  const foreign = b.pay('2026-05-20', 40500);
  const mine = a.pay('2026-05-20', 100);
  a.file(...Q);
  assert.equal(a.mark('2026-Q1', { entryId: foreign }).error, 'entry_not_found');
  const theirs = must(b.mark('2026-Q1', { entryId: foreign, idempotencyKey: 'shared' })).statementId;
  assert.deepEqual([a.marked(...Q), a.waiting()], [[], Q]);
  assert.equal(a.mark('2026-Q1', { takeBack: theirs }).error, 'statement_not_found');
  assert.equal(a.mark('2026-Q1', { paid: false }).error, 'not_marked');
  must(a.mark('2026-Q2', { idempotencyKey: 'shared' }), 'a key of another book is free here');
  assert.deepEqual([a.marked(...Q), b.marked(...Q)], [['2026-Q2'], ['2026-Q1']]);
  b.book('2026-07-10', [['1100', 8100], ['2200', -8100]]);
  assert.equal(must(a.mark('2026-Q3')).payment.marked && a.rows().every((r) => r.workspace_id === a.workspaceId), true);
  // A Storno row of another book that points at this book's booking ends nothing here.
  must(a.mark('2026-Q1', { entryId: mine }));
  const { db } = a.store;
  const other = b.pay('2026-05-21', 100);
  const cols = db.prepare('PRAGMA table_info(journal_entry)').all().map((c) => c.name);
  const row = db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(other);
  db.prepare(`INSERT INTO journal_entry (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => ({ id: 'foreign-storno', reverses_entry_id: mine, idempotency_key: 'foreign-storno' })[c] ?? row[c]));
  assert.deepEqual(a.marked('2026-Q1'), ['2026-Q1']);
});

test('an agent only drafts: nothing is written until a person approves, and the approval is judged as the book stands then', () => {
  const draft = (w, more = {}) => {
    const answer = handleRest('vat_mark_paid', { workspaceId: w.workspaceId, period: '2026-Q1', idempotencyKey: 'agent', ...more }, w.deps('agent')).body;
    const id = answer.actionId ?? answer.agentActionId ?? answer.vorschlag?.actionId;
    assert.equal(typeof id, 'string', JSON.stringify(answer));
    return () => handleRest('approve_drafted_action', { workspaceId: w.workspaceId, actionId: id, idempotencyKey: `ok-${id}` }, w.deps('studio')).body;
  };
  const w = world();
  const approve = draft(w);
  assert.deepEqual([w.rows().length, w.marked('2026-Q1')], [0, []]);
  must(approve());
  assert.deepEqual([w.rows().length, w.marked('2026-Q1')], [1, ['2026-Q1']]);
  const late = world();
  const paid = late.pay('2026-05-20', 40500);
  const stale = draft(late, { entryId: paid });
  late.storno(paid, '2026-05-21');
  assert.match(JSON.stringify(stale()), /entry_not_standing/, 'its booking was reversed since');
  assert.equal(late.rows().length, 0);
  const twice = world();
  const second = draft(twice);
  must(twice.mark('2026-Q1'));
  assert.match(JSON.stringify(second()), /already_marked/);
  assert.equal(twice.rows().length, 1);
});

test('vat_periods without withPaid answers as before; over REST the same mark', () => {
  const w = world();
  assert.equal('payment' in must(w.call('vat_periods', { year: '2026' })).periods[0], false);
  assert.equal(w.call('vat_periods', { year: '2026', withPaid: 'yes' }).error, 'invalid_input');
  const res = handleRest('vat_mark_paid', { workspaceId: w.workspaceId, period: '2026-Q1', idempotencyKey: 'rest' }, w.deps('studio'));
  assert.deepEqual([res.status, res.body.ok, w.marked('2026-Q1')], [200, true, ['2026-Q1']]);
});

test('the card asks only about a filed period and offers only filed older ones; any ended one can be marked', () => {
  const w = world();
  w.file('2026-Q3');
  assert.deepEqual([w.of('2026-Q1').asks, w.of('2026-Q1').canMark], [false, true]);
  assert.deepEqual([w.of('2026-Q3').asks, w.of('2026-Q3').olderUnmarked], [true, []]);
  w.file('2026-Q1', '2026-Q2');
  assert.deepEqual(w.of('2026-Q3').olderUnmarked, ['2026-Q1', '2026-Q2']);
  assert.deepEqual([w.of('2026-Q4').asks, w.of('2026-Q4').canMark], [false, false]);
});

test('one booking for several quarters: its Storno ends the word for each of them (critic on fb6699222)', () => {
  const w = world();
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 200000);
  w.sale('2026-08-10', 300000);
  const all = w.pay('2026-11-05', 81000);
  must(w.mark('2026-Q2'));
  must(w.mark('2026-Q3', { entryId: all, older: ['2026-Q1', '2026-Q2'] }));
  assert.deepEqual(w.rows().map((r) => [r.period_label, r.entry_id]), [['2026-Q2', null], ['2026-Q3', all], ['2026-Q1', all]]);
  w.storno(all, '2026-11-06');
  assert.deepEqual([w.marked('2026-Q1', '2026-Q2', '2026-Q3'), w.waiting()], [['2026-Q2'], ['2026-Q1', '2026-Q3']], 'Q2 had a word of its own');
});

test('who said it is who did it, a draft is no booking, and a withdrawal is archived in the trail', () => {
  const w = world();
  const { entryId } = must(w.call('save_draft', { date: '2026-05-05', description: 'Entwurf', lines: [{ account: w.acc('2200'), debit: 100 }, { account: w.acc('1020'), credit: 100 }], idempotencyKey: 'd' }));
  assert.equal(w.mark('2026-Q1', { entryId }).error, 'entry_not_found');
  must(w.mark('2026-Q1', {}, 'agent'));
  must(w.mark('2026-Q1', { paid: false }));
  assert.deepEqual(w.rows().map((r) => [r.action, r.actor]), [['paid', 'agent'], ['withdrawn', 'studio']]);
  assert.deepEqual(w.store.db.prepare("SELECT action, actor FROM audit_log WHERE entity_kind = 'vat_paid_mark' ORDER BY rowid").all().map((r) => [r.action, r.actor]), [['update', 'agent'], ['archive', 'studio']]);
});

test('only the right to file VAT marks: a member with every VAT right but `vat_file` is refused, and nothing is written', () => {
  const w = world();
  const role = (name, capabilities) => must(w.call('define_role', { name, capabilities, idempotencyKey: name })).roleId;
  const reads = role('Liest', ['read_books', 'read_vat', 'manage_vat_config']);
  must(w.call('invite_member', { email: 'frist@example.invalid', role: reads, idempotencyKey: 'i' }));
  const seat = must(w.call('list_members')).members.find((m) => m.actorId === 'agent');
  const say = (key) => handleRest('vat_mark_paid', { workspaceId: w.workspaceId, period: '2026-Q1', idempotencyKey: key }, w.deps('agent')).body;
  must(w.call('set_role', { memberId: seat.memberId, role: reads }));
  assert.equal(say('without').error, 'permission_denied');
  must(w.call('set_role', { memberId: seat.memberId, role: role('Reicht ein', ['read_books', 'read_vat', 'vat_file']) }));
  assert.notEqual(say('with').error, 'permission_denied');
  assert.equal(w.rows().length, 0, 'and an agent with the right still only drafts');
});
