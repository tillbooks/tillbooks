// M-S4 (US-E02.8): the maximum of a kind of cost counts per line or per day. A hint, never a refusal. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createClaim, upsertLine, upsertCategory, listCategories, submitClaim, approveClaim, cancelClaim, rejectClaim, reverseClaim, deleteLine, getClaim } from '../../dist/core/hr/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { makeContext } from '../../dist/core/context.js';
import { setup, addEmployee } from './support.mjs';

const world = () => {
  const t = setup();
  const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'claimant', clock: t.clock, ids: t.ids });
  let n = 0;
  const key = () => `k${(n += 1)}`;
  const claimOf = (employeeId) => createClaim(ctx, { employeeId, title: 'Juni', idempotencyKey: key() }).claimId;
  const line = (claimId, amountMinor, l = {}) => {
    const r = upsertLine(ctx, { claimId, line: { expenseDate: '2026-06-15', category: 'small', amountMinor, ...l }, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const cap = (over) => upsertCategory(t.ctx, { category: { id: 'small', label: 'Kleinspesen Aussendienst', accountNumber: '6500', capMinor: 2000, ...over }, idempotencyKey: key() });
  return { t, ctx, key, claimOf, line, cap };
};
const over = (r) => (r.warnings ?? []).includes('over_category_cap');

test('without a word the maximum counts per line, as before', () => {
  const w = world();
  assert.equal(w.cap({}).category.capPer, 'line');
  const claim = w.claimOf(addEmployee(w.t.ctx, {}, 'e1').employeeId);
  assert.equal(over(w.line(claim, 1400)), false);
  assert.equal(over(w.line(claim, 1700)), false);
  assert.equal(over(w.line(claim, 2300)), true);
  assert.ok(listCategories(w.t.ctx, {}).categories.every((c) => c.capPer === 'line'));
});

test('per day the lines of one person, kind and day count together, over every live claim', () => {
  const w = world();
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const me = addEmployee(w.t.ctx, {}, 'e1').employeeId;
  const claim = w.claimOf(me);
  const first = w.line(claim, 1400);
  assert.equal(over(first), false);
  assert.equal(over(w.line(claim, 600)), false, 'exactly the maximum is not over it');
  assert.equal(over(w.line(claim, 1)), true);
  assert.equal(over(w.line(claim, 1700, { expenseDate: '2026-06-16' })), false, 'another day');
  assert.equal(over(w.line(claim, 1700, { category: 'meals' })), false, 'another kind');
  assert.equal(over(w.line(w.claimOf(addEmployee(w.t.ctx, {}, 'e2').employeeId), 1700)), false, 'another person');
  assert.equal(over(w.line(w.claimOf(me), 100)), true, 'a second claim of the same person');
  assert.equal(over(w.line(claim, 1300, { lineId: first.lineId, expenseDate: '2026-06-17' })), false, 'a line moved to another day does not count twice');
});

test('per day a cancelled claim does not count, and only the two words are taken', () => {
  const w = world();
  assert.deepEqual([w.cap({ capPer: 'week' }).error, w.cap({ capPer: 'week' }).field], ['invalid_input', 'category.capPer']);
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const me = addEmployee(w.t.ctx, {}, 'e1').employeeId;
  const gone = w.claimOf(me);
  w.line(gone, 1900);
  assert.equal(cancelClaim(w.ctx, { claimId: gone, idempotencyKey: w.key() }).ok, true);
  const claim = w.claimOf(me);
  assert.equal(over(w.line(claim, 1900)), false);
  // What a later write does not name stays as it is.
  assert.equal(w.cap({ label: 'Kleinspesen' }).category.capPer, 'day');
  assert.equal(over(w.line(claim, 1900)), true);
  assert.equal(submitClaim(w.ctx, { claimId: claim, idempotencyKey: w.key() }).ok, true);
  assert.equal(approveClaim(w.t.ctx, { claimId: claim, confirm: true, idempotencyKey: w.key() }).ok, true, 'a hint, never a refusal');
});

// The same rows in another company's book, person id included, so only the company tells them apart.
const copyInto = (db, table, id, over) => {
  const row = { ...db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id), ...over };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
};

test('per day the lines of another company never count', () => {
  const w = world();
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const claim = w.claimOf(addEmployee(w.t.ctx, {}, 'e1').employeeId);
  const mine = w.line(claim, 1400);
  const db = w.t.store.db;
  db.exec('PRAGMA foreign_keys = OFF');
  copyInto(db, 'expense_claim', claim, { id: 'x-claim', workspace_id: 'ws-other' });
  copyInto(db, 'expense_line', mine.lineId, { id: 'x-line', claim_id: 'x-claim', workspace_id: 'ws-other' });
  assert.equal(over(w.line(claim, 600)), false);
});

test('per day the hint follows the other lines of the day: an edit, a delete and a rejected claim take it back, a delete can bring it', () => {
  const w = world();
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const me = addEmployee(w.t.ctx, {}, 'e1').employeeId;
  // The claim's own warnings (what the approver reads) and the line's must agree.
  const saidOf = (claimId) => {
    const r = getClaim(w.t.ctx, { claimId });
    const listed = r.warnings.filter((x) => x.code === 'over_category_cap').map((x) => x.lineId).sort();
    assert.deepEqual(r.claim.lines.filter((l) => l.warnings.includes('over_category_cap')).map((l) => l.id).sort(), listed);
    return listed;
  };
  const drop = (claimId, lineId) => assert.equal(deleteLine(w.ctx, { claimId, lineId, idempotencyKey: w.key() }).ok, true);

  const edited = w.claimOf(me);
  const a = w.line(edited, 1400);
  const b = w.line(edited, 1700);
  assert.deepEqual(saidOf(edited), [a.lineId, b.lineId].sort(), 'the day is over it, so both lines say so');
  w.line(edited, 300, { lineId: a.lineId });
  assert.deepEqual(saidOf(edited), [], 'after an edit');
  w.line(edited, 1400, { lineId: a.lineId });
  assert.equal(saidOf(edited).length, 2);
  drop(edited, a.lineId);
  assert.deepEqual(saidOf(edited), [], 'after a delete');

  const day = { expenseDate: '2026-06-18' };
  const first = w.claimOf(me);
  w.line(first, 1400, day);
  const second = w.claimOf(me);
  const kept = w.line(second, 1700, day);
  assert.equal(submitClaim(w.ctx, { claimId: first, idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(saidOf(second), [kept.lineId]);
  assert.equal(rejectClaim(w.t.ctx, { claimId: first, reason: 'doppelt', idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(saidOf(second), [], 'a rejected claim no longer counts');

  assert.equal(settingsSet(w.t.ctx, { key: 'spesen.negative_lines', value: 'on', reason: 'x', idempotencyKey: w.key() }).ok, true);
  const minus = w.claimOf(me);
  const on = { expenseDate: '2026-06-19' };
  w.line(minus, 1500, on);
  const back = w.line(minus, -600, on);
  w.line(minus, 1000, on);
  assert.deepEqual(saidOf(minus), []);
  drop(minus, back.lineId);
  assert.equal(saidOf(minus).length, 2, 'the day is 25.00 now');
});

const capSaid = (w, claimId) => getClaim(w.t.ctx, { claimId }).warnings.filter((x) => x.code === 'over_category_cap').map((x) => x.lineId);

test('a claim that is decided keeps the hint it was submitted with, whatever the maximum or the day become', () => {
  const w = world();
  const me = addEmployee(w.t.ctx, {}, 'e1').employeeId;
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const claim = w.claimOf(me);
  const lines = [w.line(claim, 1400).lineId, w.line(claim, 1700).lineId];
  assert.equal(submitClaim(w.ctx, { claimId: claim, idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(capSaid(w, claim).sort(), [...lines].sort());
  assert.equal(approveClaim(w.t.ctx, { claimId: claim, confirm: true, idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(capSaid(w, claim).sort(), [...lines].sort(), 'both lines, as they were submitted');
  assert.equal(w.cap({ capPer: 'day', capMinor: 9000 }).ok, true);
  assert.equal(capSaid(w, claim).length, 2, 'raised later');

  const quiet = w.claimOf(me);
  w.line(quiet, 1900, { expenseDate: '2026-06-20' });
  assert.equal(submitClaim(w.ctx, { claimId: quiet, idempotencyKey: w.key() }).ok, true);
  assert.equal(approveClaim(w.t.ctx, { claimId: quiet, confirm: true, idempotencyKey: w.key() }).ok, true);
  assert.equal(w.cap({ capPer: 'day', capMinor: 1000 }).ok, true);
  assert.deepEqual(capSaid(w, quiet), [], 'lowered later');
});

test('until it is decided a claim is judged with the maximum of today: another way of counting, none at all, another claim of the day', () => {
  const w = world();
  const me = addEmployee(w.t.ctx, {}, 'e1').employeeId;
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const claim = w.claimOf(me);
  w.line(claim, 1400);
  w.line(claim, 1700);
  assert.equal(capSaid(w, claim).length, 2);
  assert.equal(w.cap({ capPer: 'line' }).ok, true);
  assert.deepEqual(capSaid(w, claim), [], 'each line for itself');
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  assert.equal(capSaid(w, claim).length, 2);
  assert.equal(w.cap({ capPer: 'line', capMinor: null }).ok, true);
  assert.deepEqual(capSaid(w, claim), [], 'no maximum');

  assert.equal(w.cap({ capPer: 'day', capMinor: 2000 }).ok, true);
  const day = { expenseDate: '2026-06-21' };
  const waiting = w.claimOf(me);
  w.line(waiting, 1400, day);
  assert.equal(submitClaim(w.ctx, { claimId: waiting, idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(capSaid(w, waiting), []);
  const other = w.claimOf(me);
  w.line(other, 1700, day);
  assert.equal(capSaid(w, waiting).length, 1, 'a submitted claim follows the day');
  // A reversed claim no longer counts.
  assert.equal(submitClaim(w.ctx, { claimId: other, idempotencyKey: w.key() }).ok, true);
  assert.equal(approveClaim(w.t.ctx, { claimId: other, confirm: true, idempotencyKey: w.key() }).ok, true);
  assert.equal(capSaid(w, waiting).length, 1);
  assert.equal(reverseClaim(w.t.ctx, { claimId: other, reason: 'falsch', confirm: true, idempotencyKey: w.key() }).ok, true);
  assert.deepEqual(capSaid(w, waiting), []);
});

test('per day a line in another currency counts with its amount in the currency of the book, and an edited line once', () => {
  const w = world();
  assert.equal(w.cap({ capPer: 'day' }).ok, true);
  const claim = w.claimOf(addEmployee(w.t.ctx, {}, 'e1').employeeId);
  // EUR 20.00 at 0.5 are CHF 10.00: with 10.00 more the day is exactly at the maximum.
  const eur = w.line(claim, 2000, { currency: 'EUR', fxRate: '0.5' });
  assert.equal(getClaim(w.t.ctx, { claimId: claim }).claim.lines.find((l) => l.id === eur.lineId).amountBaseMinor, 1000);
  const chf = w.line(claim, 1000);
  assert.equal(over(chf), false);
  assert.equal(over(w.line(claim, 1000, { lineId: chf.lineId })), false, 'the line itself is not its own rest of the day');
  assert.equal(over(w.line(claim, 1001, { lineId: chf.lineId })), true);
});

test('the maximum of another company’s kind with the same name never counts', () => {
  const w = world();
  assert.equal(w.cap({ capMinor: 9000 }).ok, true);
  const claim = w.claimOf(addEmployee(w.t.ctx, {}, 'e1').employeeId);
  const db = w.t.store.db;
  db.exec('PRAGMA foreign_keys = OFF');
  const mine = db.prepare('SELECT * FROM expense_category WHERE workspace_id = ? AND id = ?').get(w.t.workspaceId, 'small');
  const cols = Object.keys(mine);
  const put = db.prepare(`INSERT INTO expense_category (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  // Stored before our row and sorted before it too, so a read without the company finds the other one by either order.
  db.prepare('DELETE FROM expense_category WHERE workspace_id = ? AND id = ?').run(w.t.workspaceId, 'small');
  put.run(...cols.map((c) => (c === 'workspace_id' ? '0-other' : c === 'cap_minor' ? 100 : mine[c])));
  put.run(...cols.map((c) => mine[c]));
  assert.equal(over(w.line(claim, 1400)), false);
});
