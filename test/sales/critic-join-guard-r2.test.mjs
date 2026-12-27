// @ts-nocheck
/**
 * Critic of the repair ca6222a14e (one question about the customer of an order; an agreement is a record of its customer):
 * every way an order comes to a customer, against a rule written here and not read from the engine. Invented data only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { handleRest } from '../../dist/api/rest.js';
import { customerOfRecord } from '../../dist/core/sales/customerRecordWas.js';
import { world } from './customer-standing-support.mjs';

const WHY = 'Bar bezahlt bei Abholung';
const dump = (w) =>
  w.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(({ name }) => `${name} ${JSON.stringify(w.store.db.prepare(`SELECT * FROM "${name}"`).all())}`);
const archive = (w, contactId) => w.must('archive_contact', { contactId, idempotencyKey: w.key('arch') });
const notes = (w, contactId) => w.rows.notes(contactId).map((n) => n.body).filter((b) => b.includes('archivierten Kontakt'));

/** Each way: what has to stand before the customer changes, and the call that then brings an order to them. */
const WAYS = {
  sales_order_create: (w, c) => ({ contactId: c, lines: [w.line()] }),
  sales_order_update: (w) => ({ salesOrderId: w.must('sales_order_create', { contactId: w.customer('Pension Seeblick'), lines: [w.line()], idempotencyKey: w.key('o') }).salesOrder.id, contactId: 'C' }),
  sales_order_from_quote: (w, c) => {
    const q = w.must('create_document', w.doc('quote', c)).document.id;
    w.store.db.prepare("UPDATE document SET status = 'accepted' WHERE id = ?").run(q);
    return { quoteId: q };
  },
  sales_order_duplicate: (w, c) => ({ salesOrderId: w.must('sales_order_create', { contactId: c, lines: [w.line()], idempotencyKey: w.key('o') }).salesOrder.id }),
  'sales_order_duplicate for another': (w) => ({ salesOrderId: w.must('sales_order_create', { contactId: w.customer('Pension Seeblick'), lines: [w.line()], idempotencyKey: w.key('o') }).salesOrder.id, contactId: 'C' }),
  sales_agreement_call_off: (w, c) => {
    const a = w.must('sales_agreement_save', { contactId: c, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: w.key('ag') });
    return { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 1000 }] };
  },
};
function scene(way, { ask, archived, blocked, limit, rule }) {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const input = WAYS[way](w, contactId);
  if (input.contactId === 'C') input.contactId = contactId;
  if (limit) {
    w.set('contacts.limit_notice', 'reason');
    w.must('contacts_set_credit_limit', { contactId, limitMinor: 0, reason: 'Prüfung', idempotencyKey: w.key('l') });
  }
  if (blocked) w.block(contactId, 'all', 'Betreibung läuft');
  if (archived) archive(w, contactId);
  w.set('sales_orders.archived_contact', ask ? 'ask' : 'warn');
  w.set('contacts.override_standing', rule);
  return { w, contactId, call: (more = {}, actor) => (actor ? w.as(actor) : w.run)(way.split(' ')[0], { ...input, idempotencyKey: 'go', ...more }) };
}
const named = (r) => new Set([r.error, ...(r.reasons ?? []).map((x) => x.code)]);

for (const way of Object.keys(WAYS)) {
  test(`${way}: what is asked, named, written down and rolled back, in every mix of archive, block, limit and settings`, () => {
    let refusedN = 0, madeN = 0;
    for (let bits = 0; bits < 16; bits += 1) {
      for (const rule of ['with_reason', 'never']) {
        const s = { ask: !!(bits & 1), archived: !!(bits & 2), blocked: !!(bits & 4), limit: !!(bits & 8), rule };
        const what = `${way} ${JSON.stringify(s)}`;
        const { w, contactId, call } = scene(way, s);
        const questions = [...(s.blocked ? ['customer_blocked'] : []), ...(s.limit ? ['customer_over_limit'] : []), ...(s.archived && s.ask ? ['contact_archived'] : [])];
        const before = dump(w);
        let r = call();
        if (questions.length > 0) {
          assert.equal(r.ok, false, what);
          assert.deepEqual([...named(r)].sort(), [...questions].sort(), `${what}: every question is named, and no other`);
          assert.deepEqual(dump(w), before, `${what}: a refusal leaves nothing`);
          if (questions.length === 1 && questions[0] === 'contact_archived') assert.deepEqual([r.overrideWith, r.setting], ['overrideReason', 'sales_orders.archived_contact'], what);
          const blank = call({ overrideReason: '   ' });
          assert.equal(blank.ok, false, `${what}: a blank reason is none`);
          const long = call({ overrideReason: 'x'.repeat(501) });
          assert.deepEqual([long.error, long.field], ['invalid_input', 'overrideReason'], what);
          assert.deepEqual(dump(w), before, what);
          r = call({ overrideReason: WHY });
          if (s.blocked && rule === 'never') {
            assert.deepEqual([r.ok, r.override], [false, 'never'], what);
            assert.deepEqual(dump(w), before, what);
            refusedN += 1;
            w.store.close();
            continue;
          }
        }
        assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
        madeN += 1;
        const given = questions.length > 0;
        assert.equal((r.warnings ?? []).some((x) => x.code === 'contact_archived'), s.archived, `${what}: archived is said`);
        if (!s.archived && !given) assert.equal('warnings' in r, false, `${what}: nothing to say, no key`);
        const codes = w.rows.overrides().flatMap((o) => JSON.parse(o.codes)).sort();
        assert.deepEqual(codes, questions.filter((q) => q !== 'contact_archived').sort(), what);
        assert.equal(notes(w, contactId).length, s.archived && given ? 1 : 0, `${what}: the reason about the archive`);
        assert.equal(w.rows.audit('contact_archived_override').length, s.archived && given ? 1 : 0, what);
        const orders = w.rows.orders();
        assert.deepEqual(call(given ? { overrideReason: WHY } : {}), r, `${what}: the retry answers the first`);
        assert.equal(w.rows.orders(), orders);
        w.store.close();
      }
    }
    assert.ok(refusedN > 0 && madeN > 0);
  });

  test(`${way}: made first, archived and blocked after, the retry still answers the first order; a merged customer is refused naming the survivor`, () => {
    const { w, contactId, call } = scene(way, { ask: true, rule: 'with_reason' });
    const first = call();
    assert.equal(first.ok, true, JSON.stringify(first));
    w.block(contactId, 'all');
    archive(w, contactId);
    assert.deepEqual(call(), first);
    if (way === 'sales_agreement_call_off' || way === 'sales_order_from_quote' || way === 'sales_order_duplicate') return;
    const m = scene(way, { ask: true, rule: 'with_reason' });
    const survivor = m.w.customer('Hotel Birkenhof Nachfolge AG');
    m.w.must('contacts_merge', { sourceId: m.contactId, targetId: survivor, idempotencyKey: 'm' });
    const before = dump(m.w);
    for (const more of [{}, { overrideReason: WHY }]) {
      const no = m.call(more);
      assert.deepEqual([no.error, no.survivorId], ['contact_merged', survivor], JSON.stringify(no));
    }
    assert.deepEqual(dump(m.w), before);
  });

  test(`${way}: under «person» an agent's reason passes the archive and never the block, and one refusal names both`, () => {
    const { w, call } = scene(way, { ask: true, archived: true, blocked: true, rule: 'person' });
    const before = dump(w);
    const no = call({}, 'agent');
    assert.deepEqual([no.ok, [...named(no)].sort(), no.override], [false, ['contact_archived', 'customer_blocked'], 'person_only'], JSON.stringify(no));
    const again = call({ overrideReason: WHY }, 'agent');
    assert.deepEqual([again.ok, again.override], [false, 'person_only'], JSON.stringify(again));
    assert.deepEqual(dump(w), before);
    assert.equal(call({ overrideReason: WHY }).ok, true, 'a person may');
  });
}

test('warn: a reason that nobody asked for is recorded, a too long one refused', () => {
  for (const way of Object.keys(WAYS)) {
    const { w, contactId, call } = scene(way, { archived: true, rule: 'with_reason' });
    const before = dump(w);
    assert.equal(call({ overrideReason: 'x'.repeat(501) }).error, 'invalid_input', way);
    assert.deepEqual(dump(w), before);
    assert.equal(call({ overrideReason: WHY }).ok, true, way);
    assert.deepEqual([notes(w, contactId).length, w.rows.audit('contact_archived_override').length], [1, 1], way);
  }
});

test('sales_order_update: the same customer sent again, and none, ask nothing; an ordinary change answers no warning', () => {
  const w = world();
  w.set('sales_orders.archived_contact', 'ask');
  const contactId = w.customer();
  const id = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o' }).salesOrder.id;
  w.block(contactId, 'all');
  archive(w, contactId);
  const up = (more) => w.must('sales_order_update', { salesOrderId: id, idempotencyKey: w.key('u'), ...more });
  for (const more of [{ contactId, notes: 'eins' }, { notes: 'zwei' }, { contactId: null }, { contactId: w.customer('Pension Seeblick') }]) assert.equal('warnings' in up(more), false, JSON.stringify(more));
  const no = w.run('sales_order_update', { salesOrderId: id, contactId, idempotencyKey: 'back' });
  assert.deepEqual([...named(no)].sort(), ['contact_archived', 'customer_blocked'], 'moved back to them it is a new question');
  assert.equal(w.rows.overrides().length, 0);
});

test('a draft moved with a reason for more than was agreed: the archive is a question of its own', () => {
  const { w, contactId, call } = scene('sales_order_update', { ask: true, archived: true, rule: 'with_reason' });
  const no = call({ allowMoreThanAgreed: true, overrideReason: WHY });
  assert.deepEqual([no.error, no.overrideWith], ['contact_archived', 'overrideCustomer, overrideReason']);
  assert.equal(call({ allowMoreThanAgreed: true, overrideCustomer: true, overrideReason: WHY }).ok, true);
  assert.equal(notes(w, contactId).length, 1);
});

/** The one of these acts that waits for a person: more than was agreed. The others an agent does itself (tested above). */
test('a call-off an agent proposes and a person approves: of a customer archived and blocked: both are named, or both are written down', () => {
  for (const rule of ['with_reason', 'person', 'never']) {
    for (const overrideCustomer of [false, true]) {
      const what = `${rule} ${overrideCustomer}`;
      const w = world();
      w.set('sales_orders.call_off', 'on');
      w.set('sales_orders.archived_contact', 'ask');
      w.set('contacts.override_standing', rule);
      const contactId = w.customer();
      const a = w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: 'ag' });
      w.block(contactId, 'all');
      archive(w, contactId);
      const body = { workspaceId: w.workspaceId, agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], allowMoreThanAgreed: true, overrideReason: WHY, idempotencyKey: 'agent', ...(overrideCustomer ? { overrideCustomer } : {}) };
      const drafted = handleRest('sales_agreement_call_off', body, { ...w.ctx, origin: undefined, actor: 'agent' }).body;
      assert.equal(drafted.drafted, true, `${what}: ${JSON.stringify(drafted).slice(0, 300)}`);
      const orders = dump(w).filter((l) => /^(sales_order|so_line|customer_override|contact_activity|number_sequence) /.test(l));
      const text = JSON.stringify(w.run('approve_drafted_action', { actionId: drafted.actionId, idempotencyKey: 'yes' }));
      const passes = overrideCustomer && rule !== 'never';
      assert.equal(w.rows.orders(), passes ? 1 : 0, `${what}: ${text.slice(0, 500)}`);
      assert.deepEqual([w.rows.overrides().length, notes(w, contactId).length], passes ? [1, 1] : [0, 0], what);
      if (passes) continue;
      assert.match(text, /customer_blocked/, what);
      if (!overrideCustomer) assert.match(text, /contact_archived/, `${what}: ${text.slice(0, 500)}`);
      assert.deepEqual(dump(w).filter((l) => /^(sales_order|so_line|customer_override|contact_activity|number_sequence) /.test(l)), orders, what);
    }
  }
});

test('a call-off proposed before the customer was archived is stale, and makes nothing', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const a = w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: 'ag' });
  const drafted = handleRest('sales_agreement_call_off', { workspaceId: w.workspaceId, agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], allowMoreThanAgreed: true, overrideCustomer: true, overrideReason: WHY, idempotencyKey: 'agent' }, { ...w.ctx, origin: undefined, actor: 'agent' }).body;
  archive(w, contactId);
  assert.equal(w.run('approve_drafted_action', { actionId: drafted.actionId, idempotencyKey: 'yes' }).error, 'vorschlag_stale');
  assert.equal(w.rows.orders(), 0);
});

// --- erasure --------------------------------------------------------------------------------------------

const T = (h) => `2026-07-16T${String(h).padStart(2, '0')}:00:00.000Z`;
const S = { first: 'Lebt seither allein mit Kindern', second: 'Will nur am Freitag beliefert werden' };
/** A sentence in every place that keeps a call. */
function put(w, args, hour) {
  const id = w.key('kept');
  const j = JSON.stringify(args);
  const verb = 'sales_agreement_call_off';
  w.store.db.prepare("INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at) VALUES (?, ?, 'turn', 0, ?, 'write', ?, 'x', 'x', 0, 1, ?)").run(id, w.workspaceId, verb, j, T(hour));
  w.store.db.prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'x', ?, ?, 'rejected', ?, ?)").run(id, w.workspaceId, verb, j, id, T(hour));
  w.store.db.prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)').run(w.workspaceId, id, verb, j, T(hour));
  const cols = w.store.db.prepare('PRAGMA table_info(automation_run)').all();
  const known = { id, workspace_id: w.workspaceId, action_tool: verb, action_input: j, started_at: T(hour), status: 'failed', trigger_event: 'manual', event_ref: `manual:${id}` };
  const use = cols.filter((c) => c.name in known || (c.notnull && c.dflt_value === null && !c.pk));
  w.store.db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
  w.store.db.prepare(`INSERT INTO automation_run (${use.map((c) => c.name).join(', ')}) VALUES (${use.map(() => '?').join(', ')})`).run(...use.map((c) => known[c.name] ?? (/INT/i.test(c.type) ? 0 : 'x')));
  w.store.db.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
  return () => [['agent_call', 'args_json', 'id'], ['agent_action', 'payload_json', 'id'], ['idempotency', 'result_json', 'key'], ['automation_run', 'action_input', 'id']].map(([t, c, k]) => w.store.db.prepare(`SELECT ${c} AS j FROM ${t} WHERE ${k} = ?`).get(id).j);
}
const agreementOf = (w, contactId) => w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 9000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: w.key('ag') }).agreement.id;
const erase = (w, contactId) => w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('e') });

test('erasure: a call-off reason goes from every table with its own customer, before and after the agreement changed hands, and nobody else\'s goes', () => {
  for (const who of ['first', 'second']) {
    const w = world();
    w.set('sales_orders.call_off', 'on');
    const first = w.customer('Zita Baumgartner'), second = w.customer('Restaurant Lindenhof GmbH');
    const id = agreementOf(w, first), theirs = agreementOf(w, w.customer('Pension Seeblick'));
    const one = put(w, { agreementId: id, lines: [], overrideReason: S.first }, 8);
    const third = put(w, { agreementId: theirs, lines: [], overrideReason: 'Seeblick baut im Herbst um' }, 8);
    const gave = w.as('user_1', T(10))('sales_agreement_save', { agreementId: id, contactId: second, idempotencyKey: 'give' });
    assert.equal(gave.ok, true, JSON.stringify(gave));
    const two = put(w, { agreementId: id, lines: [], overrideReason: S.second }, 12);
    assert.deepEqual([8, 10, 12].map((h) => customerOfRecord(w.ctx, id, T(h))), [first, first, second]);
    erase(w, who === 'first' ? first : second);
    const [gone, stays, text] = who === 'first' ? [one, two, S.second] : [two, one, S.first];
    for (const j of gone()) assert.ok(!j.includes(S[who]), `${who}: ${j}`);
    for (const j of stays()) assert.ok(j.includes(text), `${who} took the other's: ${j}`);
    for (const j of third()) assert.match(j, /Seeblick baut/);
  }
});

test('erasure after a merge: the agreement of the duplicate, its former one too, are the survivor\'s', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const dup = w.customer('Z. Baumgartner'), target = w.customer('Zita Baumgartner'), other = w.customer('Restaurant Lindenhof GmbH');
  const stays = agreementOf(w, dup), moved = agreementOf(w, dup);
  const kept = [put(w, { agreementId: stays, lines: [], overrideReason: S.first }, 8), put(w, { agreementId: moved, lines: [], overrideReason: S.second }, 8)];
  assert.equal(w.as('user_1', T(10))('sales_agreement_save', { agreementId: moved, contactId: other, idempotencyKey: 'give' }).ok, true);
  w.must('contacts_merge', { sourceId: dup, targetId: target, idempotencyKey: 'm' });
  erase(w, target);
  for (const j of [...kept[0](), ...kept[1]()]) assert.ok(!j.includes(S.first) && !j.includes(S.second), j);
});

test('sales_agreement_save writes whose it was only when the customer changes, and a refused save writes nothing', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const c = w.customer(), d = w.customer('Pension Seeblick');
  const id = agreementOf(w, c);
  const n = () => w.count('SELECT COUNT(*) AS n FROM customer_record_was');
  w.must('sales_agreement_save', { agreementId: id, title: 'Jahr', idempotencyKey: 's1' });
  w.must('sales_agreement_save', { agreementId: id, contactId: c, idempotencyKey: 's2' });
  assert.equal(n(), 0);
  assert.equal(w.run('sales_agreement_save', { agreementId: id, contactId: d, validFrom: 'x', idempotencyKey: 's3' }).ok, false);
  assert.equal(n(), 0);
  for (let i = 0; i < 2; i += 1) w.must('sales_agreement_save', { agreementId: id, contactId: d, idempotencyKey: 's4' });
  assert.equal(n(), 1);
});
