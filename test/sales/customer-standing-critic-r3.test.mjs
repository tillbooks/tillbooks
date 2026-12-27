// @ts-nocheck
/** D343, third look of the independent critic: probes against 22c3242d4c. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { customerOfRecord, recordsEverOf } from '../../dist/core/sales/customerRecordWas.js';
import { tableClasses } from '../../dist/core/landscape/maskShape.js';
import { world } from './customer-standing-support.mjs';

/** One book on a clock that moves with every call, spoken to through the served door. */
export function moving({ frozen = false, location } = {}) {
  let ms = Date.parse('2026-07-16T06:00:00.000Z');
  const clock = { now: () => new Date(ms).toISOString() };
  const w = world({ store: new SqliteStore({ clock, ...(location === undefined ? {} : { location }) }) });
  const tick = (n = 1000) => { if (!frozen) ms += n; };
  const as = (actor) => (verb, input) => {
    tick();
    return handleRest(verb, { workspaceId: w.workspaceId, ...input }, { store: w.store, clock, ids: w.ids, actor, embedder: true }).body;
  };
  const person = as('studio'), agent = as('agent');
  const must = (verb, input) => { const r = person(verb, { idempotencyKey: w.key('k'), ...input }); assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`); return r; };
  const customer = (name) => must('create_contact', { partyRole: 'customer', name }).contact.id;
  const db = w.store.db;
  const columns = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    .flatMap(({ name }) => db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => [name, c.name]));
  /** Every place a text stands, with how many rows hold it. */
  const holders = (text) => {
    const out = {};
    for (const [t, c] of columns) {
      const n = db.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE CAST("${c}" AS TEXT) LIKE ?`).get(`%${text}%`).n;
      if (n > 0) out[`${t}.${c}`] = n;
    }
    return out;
  };
  /** The same for many texts at once: [text] -> { place: rows }. */
  const census = (common, texts) => {
    const out = new Map(texts.map((t) => [t, {}]));
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
      const cols = columns.filter(([t]) => t === name).map(([, c]) => c);
      const rows = db.prepare(`SELECT * FROM "${name}" WHERE ${cols.map((c) => `CAST("${c}" AS TEXT) LIKE ?`).join(' OR ')}`).all(...cols.map(() => `%${common}%`));
      for (const row of rows) for (const c of cols) if (String(row[c]).includes(common)) for (const t of texts) if (String(row[c]).includes(t)) { const o = out.get(t); o[`${name}.${c}`] = (o[`${name}.${c}`] ?? 0) + 1; }
    }
    return out;
  };
  return { ...w, census, person, agent, must, customer, db, holders, tick, clock, now: clock.now };
}

const line = { description: 'Tisch, Eiche', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const KINDS = {
  invoice: {
    make: (w, c, why) => w.must('create_document', { type: 'invoice', contactId: c, lines: [line], overrideReason: why }).document.id,
    move: (id, c, why) => ['update_document', { documentId: id, patch: { contactId: c }, overrideReason: why }],
    remove: (id) => ['transition_document', { documentId: id, to: 'cancelled' }],
    ask: (id, why) => ['issue_invoice', { invoiceId: id, overrideCustomer: true, overrideReason: why }],
  },
  quote: {
    make: (w, c, why) => w.must('quotes_create', { contactId: c, lines: [line], overrideReason: why }).document.id,
    move: (id, c, why) => ['document_edit', { documentId: id, ops: [{ op: 'set', fields: { contactId: c } }], overrideReason: why }],
    remove: (id) => ['transition_document', { documentId: id, to: 'cancelled' }],
    ask: (id, why) => ['quotes_send', { quoteId: id, overrideCustomer: true, overrideReason: why }],
  },
  order: {
    make: (w, c, why) => w.must('sales_order_create', { contactId: c, lines: [line], overrideReason: why }).salesOrder.id,
    move: (id, c, why) => ['sales_order_update', { salesOrderId: id, contactId: c, overrideReason: why }],
    ask: (id, why) => ['sales_order_confirm', { salesOrderId: id, overrideCustomer: true, overrideReason: why }],
  },
  project: {
    silent: true,
    make: (w, c) => w.must('project_create', { name: 'Umbau', contactId: c, billingMethod: 'fixed', fixedFeeMinor: 500000 }).project.id,
    move: (id, c) => ['project_update', { projectId: id, patch: { contactId: c } }],
    remove: (id) => ['project_delete', { projectId: id }],
    ask: (id, why) => ['billing_generate_fixed_fee', { projectId: id, overrideReason: why }],
  },
  mandate: {
    silent: true,
    make: (w, c) => w.must('retainer_create', { contactId: c, period: 'monthly', feeRappen: 200000, includedHours: 8, rollover: false, startsOn: '2026-07-01', taxCode: 'UST81' }).retainer.id,
    move: (id, c) => ['retainer_update', { retainerId: id, patch: { contactId: c } }],
    ask: (id, why) => ['retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', overrideReason: why }],
  },
};
const AUDIT = /^audit_log\./;

function sequence(seed, steps = 26) {
  let s = seed;
  const rnd = (n) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >> 8) % n; };
  const w = moving();
  w.must('settings_set', { key: 'billing.milestone_fees', value: 'on' });
  const log = [];
  const people = ['Zita Baumgartner', 'Restaurant Lindenhof GmbH', 'Pension Seeblick', 'Gasthof Krone Talbach'].map((n) => w.customer(n));
  const survivor = new Map(people.map((p) => [p, p]));
  const live = () => people.filter((p) => survivor.get(p) === p && !gone.has(p));
  const gone = new Set();
  const root = (c) => { while (survivor.get(c) !== c) c = survivor.get(c); return c; };
  const texts = []; let n = 0;
  const say = (about, how) => { const text = `Satz ${++n}x aus dem Leben`; texts.push({ text, about, how }); return text; };
  for (const p of people) w.must('contacts_set_standing', { contactId: p, blockScope: 'all', blockReason: say(p, 'block') });
  const recs = []; const phases = [];
  const refusals = {};
  const door = (who, [verb, input], tolerate = false) => {
    const r = w[who](verb, { idempotencyKey: w.key('g'), ...input });
    log.push(`${w.now().slice(11, 19)} ${who} ${verb} ${JSON.stringify(input)} -> ${r.ok ? (r.drafted ? `drafted ${r.actionId}` : 'ok') : r.error}`);
    if (!r.ok) refusals[`${verb} ${r.error}`] = (refusals[`${verb} ${r.error}`] ?? 0) + 1;
    if (!tolerate) assert.ok(r.ok, log.join('\n'));
    return r;
  };
  const removeAll = (c) => { for (const r of recs.filter((x) => !x.dead && root(x.of) === c && ['invoice', 'quote'].includes(x.kind))) { door('person', KINDS[r.kind].remove(r.id)); r.dead = true; } };
  const pending = [];
  /** What was issued or confirmed meanwhile no longer moves; an issued document is settled, so nothing waits for it. */
  const settle = () => {
    for (const r of recs.filter((x) => !x.dead)) {
      if (r.kind === 'order' && w.db.prepare('SELECT status FROM sales_order WHERE id = ?').get(r.id).status !== 'draft') r.dead = true;
      const d = w.db.prepare('SELECT status FROM document WHERE id = ?').get(r.id);
      if (d !== undefined && d.status !== 'draft') r.dead = true;
    }
    w.db.prepare("UPDATE document SET status = 'cancelled' WHERE status <> 'draft'").run();
  };
  const found = [];
  for (let i = 0; i < steps && live().length > 0; i += 1) {
    const l = live(); const c = l[rnd(l.length)]; const other = l[rnd(l.length)];
    const act = rnd(14); const rec = recs[rnd(Math.max(1, recs.length))];
    if (act <= 2 || rec === undefined) {
      const kind = ['invoice', 'quote', 'order', 'project', 'mandate'][rnd(5)];
      const id = KINDS[kind].make(w, c, KINDS[kind].silent ? undefined : say(c, `create ${kind}`));
      log.push(`make ${kind} ${id} for ${c}`); recs.push({ kind, id, of: c });
      if (kind === 'project') { const ph = w.must('project_phase_add', { projectId: id, name: 'Entwurf', feeMinor: 90000 }).phase.id; phases.push({ id: ph, project: recs.at(-1) }); }
    } else if (act <= 4 && !rec.dead && !gone.has(root(rec.of))) {
      if (root(rec.of) === other) continue;
      door('person', KINDS[rec.kind].move(rec.id, other, KINDS[rec.kind].silent ? undefined : say(other, `move ${rec.kind}`))); rec.of = other;
    } else if (act === 5 && !rec.dead && KINDS[rec.kind].remove) {
      const r = door('person', KINDS[rec.kind].remove(rec.id)); if (r.ok) rec.dead = true;
    } else if (act <= 8 && !gone.has(root(rec.of))) {
      const text = say(rec.of, `agent ask ${rec.kind}${rec.dead ? ' (deleted)' : ''}`);
      const ph = rec.kind === 'project' && rnd(2) === 0 ? phases.find((p) => p.project === rec) : undefined;
      let call = ph === undefined ? KINDS[rec.kind].ask(rec.id, text) : ['billing_generate_milestone', { phaseId: ph.id, overrideReason: text }];
      if (rnd(3) === 0) call = ['call_tool', { name: call[0], args: { idempotencyKey: w.key('in'), workspaceId: w.workspaceId, ...call[1] } }];
      const r = door('agent', call, true); if (r.drafted) { assert.ok(r.actionId, JSON.stringify(r)); pending.push(r.actionId); } settle();
    } else if (act === 9 && pending.length > 0) {
      const id = pending.splice(rnd(pending.length), 1)[0];
      door('person', [rnd(3) === 0 ? 'reject_drafted_action' : 'approve_drafted_action', { actionId: id }], true);
      for (const r of recs.filter((x) => !x.dead)) { const now = w.db.prepare(`SELECT contact_id AS c FROM ${{ order: 'sales_order', project: 'project', mandate: 'retainer' }[r.kind] ?? 'document'} WHERE id = ?`).get(r.id); if (now !== undefined) r.of = now.c; }
      settle();
    } else if (act === 10 && c !== other) {
      door('person', ['contacts_merge', { sourceId: c, targetId: other }]); survivor.set(c, other);
    } else if (act === 12) {
      const r = door('agent', rnd(2) === 0
        ? ['contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: say(c, 'agent block'), remark: say(c, 'agent remark') }]
        : ['contacts_set_credit_limit', { contactId: c, limitMinor: 1000 * rnd(90), reason: say(c, 'agent limit') }], true);
      if (r.drafted) pending.push(r.actionId);
    } else if (act === 13 && !rec.dead && !KINDS[rec.kind].silent && !gone.has(root(rec.of)) && root(rec.of) !== other) {
      const r = door('agent', KINDS[rec.kind].move(rec.id, other, say(other, `agent move ${rec.kind}`)), true);
      if (r.drafted) pending.push(r.actionId); else if (r.ok) rec.of = other;
    } else if (act === 11 && i > steps / 2) {
      removeAll(c);
      const before = look();
      door('person', ['contacts_anonymise', { contactId: c }]); gone.add(c);
      found.push(...judge(before, c));
    }
  }
  for (const c of live()) {
    removeAll(c);
    const before = look();
    door('person', ['contacts_anonymise', { contactId: c }]); gone.add(c);
    found.push(...judge(before, c));
  }
  function look() { const all = w.census('aus dem Leben', texts.map((t) => t.text)); return new Map(texts.map((t) => [t, all.get(t.text)])); }
  function judge(before, erased) {
    const out = []; const after = look();
    for (const [t, had] of before) {
      const has = after.get(t); const mine = root(t.about) === erased;
      const places = Object.keys(has).filter((k) => !AUDIT.test(k));
      if (mine && places.length > 0) out.push(`LEFT ${t.how} «${t.text}» about ${t.about}: ${places}`);
      if (!mine && JSON.stringify(has) !== JSON.stringify(had)) out.push(`TAKEN ${t.how} «${t.text}» about ${t.about} by the erasure of ${erased}: ${JSON.stringify(had)} -> ${JSON.stringify(has)}`);
    }
    return out;
  }
  w.store.close();
  return { found, log, refusals, texts: texts.length };
}

test('random orders of create, move, delete, merge, draft, approve and erase: only the erased person loses words', () => {
  const only = process.env.SEED; const all = []; const refusals = {}; let texts = 0;
  for (const seed of only ? [Number(only)] : Array.from({ length: Number(process.env.SEEDS ?? 12) }, (_, i) => 1000 + i * 7919)) {
    const r = sequence(seed); texts += r.texts;
    for (const [k, v] of Object.entries(r.refusals)) refusals[k] = (refusals[k] ?? 0) + v;
    if (r.found.length > 0) all.push(`seed ${seed}: ${r.found.join('\n   ')}${only ? `\n${r.log.join('\n')}` : ''}`);
  }
  if (process.env.SEEDS || only) console.log('## texts', texts, 'refusals', JSON.stringify(refusals));
  assert.deepEqual(all, [], all.join('\n'));
});

const S = 'Lebt seither allein mit Kindern';
const draftOf = (w, c) => w.must('create_document', { type: 'invoice', contactId: c, lines: [line] }).document.id;
const ask = (w, id, text, more = {}) => w.agent('issue_invoice', { invoiceId: id, overrideCustomer: true, overrideReason: text, idempotencyKey: w.key('ask'), ...more });
const erased = (w, contactId) => w.must('contacts_anonymise', { contactId });

for (const thrownAway of [false, true]) {
  test(`the reason a person typed, quoted by the agent and in the rejection, beside a draft only (draft ${thrownAway ? 'deleted' : 'kept'})`, () => {
    const w = moving(); const c = w.customer('Zita Baumgartner'); const d = draftOf(w, c);
    w.must('contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: S });
    const r = ask(w, d, 'Bank bürgt für sie', { agentReason: `Gesperrt wegen: ${S}. Die Bank bürgt.` });
    assert.equal(r.drafted, true, JSON.stringify(r));
    w.must('reject_drafted_action', { actionId: r.actionId, reason: `${S}, darum nicht` });
    if (thrownAway) w.must('transition_document', { documentId: d, to: 'cancelled' }); else w.db.prepare("UPDATE document SET status = 'cancelled' WHERE id = ?").run(d);
    erased(w, c);
    assert.deepEqual(w.holders(S), {});
    assert.ok(!JSON.stringify(w.person('list_drafted_actions', { status: 'rejected' })).includes(S), 'the inbox serves it back');
  });
}

test('control: the same sentence in the same fields goes when the call names the customer', () => {
  const w = moving(); const c = w.customer('Zita Baumgartner');
  w.must('contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: S });
  w.agent('create_document', { type: 'invoice', contactId: c, lines: [line], overrideReason: 'Bank bürgt für sie', agentReason: `Gesperrt wegen: ${S}.`, idempotencyKey: 'x' });
  assert.ok(w.holders(S)['agent_call.args_json'] > 0);
  w.db.prepare("UPDATE document SET status = 'cancelled'").run();
  erased(w, c);
  assert.deepEqual(w.holders(S), {});
});

test('A to B to A, deleted and asked about again: each erasure takes its own words only', () => {
  const w = moving(); const a = w.customer('Zita Baumgartner'), b = w.customer('Restaurant Lindenhof GmbH'); const d = draftOf(w, a);
  const move = (contactId) => w.must('update_document', { documentId: d, patch: { contactId } });
  ask(w, d, 'Wort eins A'); move(b); ask(w, d, 'Wort zwei B'); move(a); ask(w, d, 'Wort drei A'); w.must('transition_document', { documentId: d, to: 'cancelled' }); ask(w, d, 'Wort vier A');
  const theirs = w.holders('Wort zwei B');
  erased(w, a);
  for (const t of ['Wort eins A', 'Wort drei A', 'Wort vier A']) assert.deepEqual(w.holders(t), {}, t);
  assert.deepEqual(w.holders('Wort zwei B'), theirs);
  erased(w, b);
  assert.deepEqual(w.holders('Wort zwei B'), {});
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM customer_record_was').get().n, 0);
});

test('undo and restore of a draft write their rows too', () => {
  const w = moving(); const a = w.customer('Zita Baumgartner'), b = w.customer('Restaurant Lindenhof GmbH'); const d = draftOf(w, a);
  w.must('document_edit', { documentId: d, ops: [{ op: 'set', fields: { contactId: b } }] }); ask(w, d, 'Wort zwei B');
  const revisions = () => w.person('document_history', { documentId: d }).revisions;
  w.must('document_undo', { documentId: d, revisionId: revisions()[0].revisionId }); ask(w, d, 'Wort drei A');
  w.must('update_document', { documentId: d, patch: { contactId: b } }); ask(w, d, 'Wort vier B');
  w.must('document_restore', { documentId: d, revisionId: revisions().at(-1).revisionId });
  assert.deepEqual(w.db.prepare('SELECT contact_id AS c FROM customer_record_was ORDER BY until').all().map((r) => r.c), [a, b, a, b]);
  const mine = w.holders('Wort drei A');
  erased(w, b);
  assert.deepEqual([w.holders('Wort zwei B'), w.holders('Wort vier B'), w.holders('Wort drei A')], [{}, {}, mine]);
});

test('an old book without the table gets it at the next start, and the erasure works on it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-r3-')); const location = join(dir, 'till.db');
  try {
    const w = moving({ location }); const c = w.customer('Zita Baumgartner'); const d = draftOf(w, c);
    w.db.exec('DROP TABLE customer_record_was'); w.store.close();
    const store = new SqliteStore({ location, clock: w.clock });
    const as = (actor) => (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { store, clock: w.clock, ids: w.ids, actor, embedder: true }).body;
    as('agent')('issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: S, idempotencyKey: 'o1' }); w.tick();
    assert.ok(as('studio')('transition_document', { documentId: d, to: 'cancelled', idempotencyKey: 'o2' }).ok); w.tick();
    const left = () => store.db.prepare('SELECT COUNT(*) AS n FROM agent_call WHERE args_json LIKE ?').get(`%${S}%`).n;
    assert.equal(left(), 1);
    assert.ok(as('studio')('contacts_anonymise', { contactId: c, idempotencyKey: 'o3' }).ok);
    assert.equal(left(), 0);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('another book: each of the three statements over the new table keeps to its own workspace', () => {
  const w = moving(); const a = w.customer('Zita Baumgartner'); const d = draftOf(w, a);
  const o = world({ store: w.store, ids: w.ids }); const x = o.customer('Fremde Firma AG');
  const put = (id, ws, record, contact, until) => w.db.prepare('INSERT INTO customer_record_was (id, workspace_id, record_id, contact_id, until) VALUES (?, ?, ?, ?, ?)').run(id, ws, record, contact, until);
  put('r1', o.workspaceId, d, x, '2026-07-17T00:00:00.000Z');
  assert.equal(customerOfRecord(w.ctx, d, '2026-07-16T12:00:00.000Z'), a, 'the row that ends later is the other book\'s');
  assert.equal(customerOfRecord(w.ctx, 'doc_gone', '2026-07-16T12:00:00.000Z'), undefined);
  put('r2', o.workspaceId, 'doc_theirs', a, '2026-07-17T00:00:00.000Z');
  assert.ok(!recordsEverOf(w.ctx, [a]).has('doc_theirs'));
  w.must('transition_document', { documentId: d, to: 'cancelled' });
  erased(w, a);
  assert.deepEqual(w.db.prepare('SELECT id FROM customer_record_was ORDER BY id').all().map((r) => r.id), ['r1', 'r2']);
});

test('a masked copy keeps the moment a record changed hands, as it keeps every other instant', () => {
  const kind = (t, c) => tableClasses(moving().db, t).find((x) => x.name === c).cls.kind;
  assert.deepEqual([kind('customer_override', 'at'), kind('customer_record_was', 'until')], ['time', 'time']);
});
