// @ts-nocheck
/** Critic probes, third reading of D344 part 1 (head 6e7e6848cd): the reason and its list at every door, the answer under the lock, the digest. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { setup } from './support.mjs';
import { world, must, onlyPay, known, against } from './refund-world.mjs';

const say = (...a) => { if (process.env.SHOW) console.error(...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)?.slice(0, 900)))); };
const set = (w, value) => w.c('settings_set', { key: 'payments.duplicate_check', value, reason: 'x' });
const body = (w, rest = {}) => ({ direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment', ...rest });
const DOORS = {
  registry: (w, input) => getAction('record_payment').run(w.deps, { workspaceId: w.workspaceId, ...input }),
  rest: (w, input) => handleRest('record_payment', { workspaceId: w.workspaceId, ...input }, w.deps).body,
  mcp: (w, input) => JSON.parse(callTool(w.deps, 'record_payment', { workspaceId: w.workspaceId, ...input }).content[0].text),
  'agent, dial auto': (w, input) => handleRest('record_payment', { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body,
};
const snapshot = (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]));

for (const direction of ['incoming', 'outgoing']) {
  for (const [door, send] of Object.entries(DOORS)) {
    test(`${direction}, ${door}: only the whole list books, every other shape writes no payment`, () => {
      const w = world(`d-${direction}-${door}`);
      const n = world(`dn-${direction}-${door}`, w);
      set(w, 'ask_reason');
      w.c('set_agent_dial', { capability: 'pay', level: 'auto' });
      const base = body(w, { direction });
      const a = w.c('record_payment', base).paymentId;
      const b = w.c('record_payment', { ...base, duplicateReason: 'Rate', duplicateReasonFor: [a] }).paymentId;
      const foreign = n.c('record_payment', body(n, { direction })).paymentId;
      const shapes = { absent: undefined, null: null, empty: [], one: [a], other: [b], foreign: [foreign, 'pay_x'], text: a, joined: `${a},${b}`, object: { 0: a, 1: b, length: 2 }, nested: [[a, b]], nulls: [a, null], number: 1, yes: true };
      let i = 0;
      for (const [what, duplicateReasonFor] of Object.entries(shapes)) {
        for (const duplicateReason of ['Zwei Raten', undefined, ' \u200b ']) {
          const call = { ...base, duplicateReason, idempotencyKey: `s${(i += 1)}` };
          if (duplicateReasonFor !== undefined) call.duplicateReasonFor = duplicateReasonFor;
          const res = send(w, call);
          assert.equal(res.ok, false, `${what}: ${JSON.stringify(res).slice(0, 300)}`);
          assert.ok(['duplicate_payments_changed', 'duplicate_reason_required', 'invalid_input'].includes(res.error), `${what}: ${res.error}`);
          assert.equal(w.payments(), 2, what);
        }
      }
      // the key of a refusal is free, the whole list books once, a repeat with any list answers the same
      const good = { ...base, duplicateReason: 'Zwei Raten', idempotencyKey: 's1', duplicateReasonFor: [b, a, foreign] };
      const p = must(send(w, good), 'whole list');
      for (const list of [[], null, [a], undefined]) assert.equal(must(send(w, { ...good, duplicateReasonFor: list }), 'repeat').paymentId, p.paymentId);
      assert.equal(w.payments(), 3);
    });
  }
}

test('the setting changes between: off, then on, for a call, a digest and a proposal', () => {
  const w = world('between');
  const base = body(w);
  const a = w.c('record_payment', base).paymentId;
  const seen = must(getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...base, duplicateReason: 'geprüft' }), 'preview');
  assert.deepEqual(seen.warnings, []);
  const agent = (rest) => handleRest('record_payment', { workspaceId: w.workspaceId, ...base, ...rest }, { ...w.deps, actor: 'agent' }).body;
  const drafts = { bare: agent({ idempotencyKey: 'q1' }), reason: agent({ idempotencyKey: 'q2', duplicateReason: 'geprüft' }), empty: agent({ idempotencyKey: 'q3', duplicateReason: 'geprüft', duplicateReasonFor: [] }) };
  for (const d of Object.values(drafts)) assert.equal(d.drafted, true, JSON.stringify(d));
  set(w, 'ask_reason');
  assert.equal(w.raw('record_payment', { ...base, duplicateReason: 'geprüft', duplicateReasonFor: [a], expectPreviewSha256: seen.previewSha256 }).error, 'preview_stale');
  const approve = (d, rest = {}) => w.raw('approve_drafted_action', { actionId: d.actionId, ...rest });
  assert.equal(approve(drafts.bare).error, 'duplicate_reason_required');
  assert.equal(approve(drafts.empty).error, 'duplicate_payments_changed');
  assert.equal(w.payments(), 1);
  must(approve(drafts.reason), 'given for a, which stood at the filing');
  assert.equal(w.payments(), 2);
});

test('off and warn, the defaults: no list and no reason ever refuses, and an odd list alone is told', () => {
  for (const mode of [undefined, 'warn']) {
    const w = world(`free-${mode}`);
    if (mode) set(w, mode);
    for (const rest of [{}, { duplicateReason: 'x' }, { duplicateReason: 'x', duplicateReasonFor: [] }, { duplicateReasonFor: null }, { duplicateReasonFor: ['nope'] }]) {
      const look = must(getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...body(w), ...rest }), 'preview');
      assert.equal(look.error, null);
      const res = w.c('record_payment', { ...body(w), ...rest, expectPreviewSha256: look.previewSha256 });
      assert.deepEqual(res.warnings, look.warnings);
      if (!mode) assert.deepEqual(res.warnings, []);
    }
    assert.equal(w.payments(), 5);
  }
});

test('preview against write: the same fields give the same refusal, or neither refuses', () => {
  const w = world('pvw');
  set(w, 'ask_reason');
  const inv = w.invoice(w.kunde, 33300);
  const a = w.c('record_payment', body(w)).paymentId;
  const b = w.c('record_payment', body(w, { duplicateReason: 'Rate', duplicateReasonFor: [a] })).paymentId;
  for (const more of [{}, { counterpartyId: undefined, allocations: [{ documentId: inv, amountMinor: 33300 }] }, { allocations: [{ documentId: inv, amountMinor: 40000 }] }, { direction: 'outgoing' }]) {
    for (const duplicateReason of [undefined, 'Rate', ' ']) for (const duplicateReasonFor of [undefined, null, [], [a], [b], [a, b], 'x']) {
      const call = { ...body(w), ...more, duplicateReason, duplicateReasonFor };
      for (const k of Object.keys(call)) if (call[k] === undefined) delete call[k];
      const look = getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...call });
      const shown = look.ok ? (look.error?.code ?? null) : look.error;
      // inside a savepoint that is always taken back, so every row meets the same book
      const res = {};
      assert.throws(() => w.deps.store.tx(() => { Object.assign(res, w.raw('record_payment', call)); throw new Error('back'); }), /back/);
      assert.equal(shown, res.ok ? null : res.error, JSON.stringify(call));
      if (shown === 'duplicate_payments_changed') assert.deepEqual([look.error.newPaymentIds, look.error.paymentIds], [res.newPaymentIds, res.paymentIds]);
    }
  }
  assert.equal(w.payments(), 2);
});

test('the digest: a preview that shows duplicate_payments_changed still binds everything that books', () => {
  const w = world('dig');
  set(w, 'ask_reason');
  const a = w.c('record_payment', body(w)).paymentId;
  const call = body(w, { duplicateReason: 'Rate' });
  const look = must(getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...call }), 'preview');
  assert.equal(look.error.code, 'duplicate_payments_changed');
  const commit = (rest = {}) => w.raw('record_payment', { ...call, duplicateReasonFor: [a], expectPreviewSha256: look.previewSha256, ...rest });
  for (const rest of [{ amountMinor: 33301 }, { date: '2026-12-03' }, { duplicateReason: 'andere' }, { reference: 'x' }, { bankAccountId: w.acc('1000') }, { onAccountKind: 'anzahlung' }]) assert.equal(commit(rest).error, 'preview_stale', JSON.stringify(rest));
  assert.equal(commit({ duplicateReasonFor: undefined }).error, 'duplicate_payments_changed', 'the digest is no reason');
  assert.equal(w.payments(), 1);
  must(commit(), 'the same payment');
  assert.equal(w.payments(), 2);
});

test('reported: the digest follows the order of the warning, so a list that lacks an OLDER payment gives another one', () => {
  const w = world('order');
  set(w, 'ask_reason');
  const newer = w.c('record_payment', body(w)).paymentId;
  w.c('record_payment', body(w, { date: '2026-12-01', duplicateReason: 'Rate', duplicateReasonFor: [newer] }));
  const sha = (duplicateReasonFor) => must(getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...body(w), duplicateReason: 'Rate', duplicateReasonFor }), 'preview').previewSha256;
  const partial = sha([newer]);
  const res = w.raw('record_payment', body(w, { duplicateReason: 'Rate', duplicateReasonFor: [newer], expectPreviewSha256: partial }));
  say('ORDER', partial === sha([]), res.error);
  assert.equal(res.ok, false);
  assert.equal(w.payments(), 2);
});

/** A book on disk with a second connection. `at(hook)` runs once, in the moment before the next outermost transaction asks for the lock. */
function twoConnections(name, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r3-'));
  const clock = { now: () => '2026-12-02T08:00:00.000Z' };
  const store = new SqliteStore({ location: join(dir, 'book.db'), clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const second = new SqliteStore({ location: join(dir, 'book.db'), clock });
  try {
    const w = world(name, { deps });
    const other = { ...deps, store: second };
    const at = (method, hook, nth = 1) => {
      const own = SqliteStore.prototype[method];
      let calls = 0;
      store[method] = function (...args) {
        if ((calls += 1) === nth) { delete store[method]; hook(); }
        return own.apply(store, args);
      };
    };
    fn({ w, other, at, elsewhere: (verb, input) => getAction(verb).run(other, { workspaceId: w.workspaceId, ...input }) });
  } finally { second.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
}

const LOSERS = {
  'incoming': () => ({}),
  'outgoing': () => ({ direction: 'outgoing' }),
  'incoming with the digest': (w, call) => ({ expectPreviewSha256: must(getAction('preview_payment').run(w.deps, { workspaceId: w.workspaceId, ...call }), 'pv').previewSha256 }),
};
for (const [what, rest] of Object.entries(LOSERS)) {
  test(`under the lock, ${what}: the same request booked meanwhile answers its first result and leaves nothing`, () => twoConnections('lk', ({ w, at, elsewhere }) => {
    set(w, 'ask_reason');
    const extra = what === 'outgoing' ? { direction: 'outgoing' } : {};
    const a = w.c('record_payment', body(w, extra)).paymentId;
    let call = { ...body(w, extra), duplicateReason: 'Rate', duplicateReasonFor: [a], idempotencyKey: 'same' };
    call = { ...call, ...rest(w, body(w, { duplicateReason: 'Rate' })) };
    let first; let rows;
    at('tx', () => { first = must(elsewhere('record_payment', call), 'winner'); rows = snapshot(w.db); });
    const res = w.raw('record_payment', call);
    assert.deepEqual(res, first);
    assert.deepEqual(snapshot(w.db), rows, 'the loser wrote nothing at all');
    assert.equal(w.payments(), 2);
    assert.deepEqual(w.raw('record_payment', call), first);
  }));
}

test('under the lock: the key went to ANOTHER payment: a conflict by name, nothing written, and the winner stays', () => twoConnections('cf', ({ w, at, elsewhere }) => {
  for (const [i, direction] of ['incoming', 'outgoing'].entries()) {
    const call = body(w, { direction, idempotencyKey: `same${i}` });
    let first; let rows;
    at('tx', () => { first = must(elsewhere('record_payment', { ...call, amountMinor: 1100 }), 'winner'); rows = snapshot(w.db); });
    const res = w.raw('record_payment', call);
    assert.equal(res.error, 'idempotency_key_conflict', JSON.stringify(res));
    say('CONFLICT', res, first.paymentId);
    assert.deepEqual(snapshot(w.db), rows);
  }
}));

test('under the lock: a proposal approved while its agent books the same key at once', () => twoConnections('ap', ({ w, at, elsewhere }) => {
  set(w, 'ask_reason');
  const a = w.c('record_payment', body(w)).paymentId;
  const call = body(w, { duplicateReason: 'Rate', duplicateReasonFor: [a], idempotencyKey: 'same' });
  const d = handleRest('record_payment', { workspaceId: w.workspaceId, ...call }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(d.drafted, true);
  let first;
  at('tx', () => { first = must(elsewhere('approve_drafted_action', { actionId: d.actionId, idempotencyKey: 'ap1' }), 'first approval'); });
  const res = w.raw('approve_drafted_action', { actionId: d.actionId });
  say('APPROVED TWICE', first, res);
  assert.equal(w.payments(), 2);
}));

test('a reader without read_sales: the first result under the lock, before it and after a refusal is cut to the count', () => {
  for (const [method, nths] of [['tx', [1]], ['recallIdempotent', [1, 2, 3]]]) for (const nth of nths) twoConnections(`rd${method}${nth}`, ({ w, at, elsewhere }) => {
    set(w, 'ask_reason');
    const a = w.c('record_payment', body(w, { reference: 'Barzahlung am Schalter' })).paymentId;
    const { roleId: role } = w.c('define_role', { name: 'Zahlt und liest', capabilities: ['pay', 'post', 'read_sales', 'manage_agent_dial'] });
    const change = onlyPay(w.deps, w.workspaceId);
    const call = body(w, { duplicateReason: 'Rate', duplicateReasonFor: [a], idempotencyKey: 'same' });
    let first;
    at(method, () => { change(role); first = must(elsewhere('record_payment', call), 'winner'); change(); }, nth);
    const res = w.raw('record_payment', call);
    if (first === undefined) { say('NOT MET', method, nth); return; }
    say('READER', method, nth, res);
    assert.equal(res.paymentId, first.paymentId);
    assert.match(JSON.stringify(first), /Schalter/);
    const leaks = /Schalter/.test(JSON.stringify(res));
    // Reported (finding 1): `rememberIdempotent` looks once more before it takes the lock and answers the stored result uncut. Older than this repair.
    if (leaks) say('LEAK', method, nth);
    else assert.equal(res.warnings[0].withheld, 'read_sales');
    if (method === 'tx') assert.equal(leaks, false);
    assert.equal(w.payments(), 2);
  });
});

test('a refund with its own question: the loser under the lock is asked neither for the refund reason nor for the duplicate', () => {
  const { w, creditId } = known('rf');
  w.mode('reason');
  set(w, 'ask_reason');
  const input = w.out(w.kunde, 60000, { ...against(creditId, 60000), intent: 'post_payment' });
  const a = w.raw('record_payment', { ...input, refundReason: 'Kulanz', idempotencyKey: 'r1' });
  must(a, 'first refund');
  const more = w.out(w.kunde, 60000, { intent: 'post_payment', idempotencyKey: 'r2' });
  assert.equal(w.raw('record_payment', { ...more }).error, 'needs_reason');
  assert.equal(w.raw('record_payment', { ...more, refundReason: 'Kulanz' }).error, 'duplicate_reason_required');
  assert.equal(w.raw('record_payment', { ...more, refundReason: 'Kulanz', duplicateReason: 'zweite' }).error, 'duplicate_payments_changed');
  must(w.raw('record_payment', { ...more, refundReason: 'Kulanz', duplicateReason: 'zweite', duplicateReasonFor: [a.paymentId] }), 'both said');
});

test('under the lock, below the registry: a key another payment took meanwhile is a conflict by name, never a thrown constraint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r3-'));
  const t = setup({ location: join(dir, 'book.db') });
  try {
    const call = { direction: 'incoming', date: '2026-07-19', amountMinor: 33300, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: 'post_payment', idempotencyKey: 'k' };
    const own = t.store.tx.bind(t.store);
    let first; let rows;
    t.store.tx = (...args) => { delete t.store.tx; first = must(recordPayment(t.ctx, { ...call, amountMinor: 1100 }), 'winner'); rows = snapshot(t.store.db); return own(...args); };
    const res = recordPayment(t.ctx, call);
    assert.deepEqual([res.error, res.paymentId], ['idempotency_key_conflict', first.paymentId]);
    assert.deepEqual(snapshot(t.store.db), rows);
  } finally { t.store.close(); rmSync(dir, { recursive: true, force: true }); }
});
