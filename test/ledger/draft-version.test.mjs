// @ts-nocheck
/**
 * One draft, two people (A02 §2, `draft_changed`): a save, a post or a deletion made from an older view of a draft is
 * refused and writes nothing. Every name and amount is invented here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { makeContext } from '../../dist/core/context.js';
import { draftRefusal, draftVersionOf } from '../../dist/core/ledger/draftVersion.js';
import { fixture } from '../api/conformance-contract.mjs';

const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500));
  return r;
};

function book() {
  const fx = fixture();
  const { db } = fx.deps.store;
  let n = 0;
  const as = (actor) => (verb, input = {}) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor }).body;
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(fx.workspaceId, number).id;
  const lines = (amount) => [{ account: acc('6500'), debit: amount }, { account: acc('1020'), credit: amount }];
  const content = (amount, extra = {}) => ({ date: '2026-03-01', description: `Entwurf ${amount}`, lines: lines(amount), idempotencyKey: `dv-${(n += 1)}`, ...extra });
  const rows = () => JSON.stringify(db.prepare('SELECT * FROM journal_entry ORDER BY id').all()) + JSON.stringify(db.prepare('SELECT * FROM journal_line ORDER BY id').all());
  return { fx, db, acc, S: as('studio'), A: as('agent'), content, rows };
}
const refused = (r, reason) => {
  assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
  assert.equal(r.error, 'draft_changed');
  assert.equal(r.reason, reason);
};

test('a draft somebody else changed since is neither saved, posted nor deleted from the older view', () => {
  const { S, A, content, rows } = book();
  const { entryId } = ok(S('save_draft', content(5000)));
  const seen = ok(S('get_entry', { entryId })).draftVersion;
  ok(A('save_draft', content(7000, { entryId, draftVersion: seen })));
  const before = rows();
  refused(S('save_draft', content(5100, { entryId, draftVersion: seen })), 'other_version');
  refused(S('post_entry', content(5000, { entryId, draftVersion: seen, source: 'manual' })), 'other_version');
  refused(S('delete_draft', { entryId, draftVersion: seen, idempotencyKey: 'dv-del' }), 'other_version');
  assert.equal(rows(), before, 'nothing was written');
  // Read again, the same three go through; a refusal is not kept under its key.
  const now = ok(S('get_entry', { entryId })).draftVersion;
  assert.notEqual(now, seen);
  ok(S('delete_draft', { entryId, draftVersion: now, idempotencyKey: 'dv-del' }));
});

test('without a version: refused where somebody else wrote it last, free on your own; `always` asks everybody', () => {
  const { S, A, content } = book();
  const { entryId } = ok(S('save_draft', content(5000)));
  ok(S('save_draft', content(5100, { entryId })));
  refused(A('save_draft', content(7000, { entryId })), 'version_missing');
  ok(A('save_draft', content(7000, { entryId, draftVersion: ok(A('get_entry', { entryId })).draftVersion })));
  refused(S('save_draft', content(5200, { entryId })), 'version_missing');
  refused(S('post_entry', content(7000, { entryId, source: 'manual' })), 'version_missing');
  ok(S('settings_set', { key: 'ledger.draft_check', value: 'always', idempotencyKey: 'dv-set' }));
  refused(A('save_draft', content(7100, { entryId })), 'version_missing');
  // The setting is named only where it is what refuses.
  assert.equal(S('delete_draft', { entryId, idempotencyKey: 'dv-named' }).setting, undefined);
  const own = ok(S('save_draft', content(100))).entryId;
  assert.equal(S('delete_draft', { entryId: own, idempotencyKey: 'dv-own' }).setting, 'ledger.draft_check');
});

test('the version is the content: an unchanged save keeps it, a changed one moves it, a posted entry has none', () => {
  const { S, content } = book();
  const first = ok(S('save_draft', content(5000)));
  const { entryId } = first;
  assert.equal(ok(S('get_entry', { entryId })).draftVersion, first.draftVersion);
  assert.equal(ok(S('save_draft', content(5000, { entryId }))).draftVersion, first.draftVersion);
  const base = content(5000);
  const changed = [{ date: '2026-03-02' }, { description: 'anders' }, { ref: 'B-1' }, { lines: base.lines.slice(0, 1) }, { lines: [base.lines[1], base.lines[0]] }, { lines: [{ ...base.lines[0], debit: 5001 }, base.lines[1]] }];
  for (const other of changed) assert.notEqual(ok(S('save_draft', content(5000, { entryId, ...other }))).draftVersion, first.draftVersion, JSON.stringify(other));
  ok(S('post_entry', content(5000, { entryId, source: 'manual' })));
  assert.equal(ok(S('get_entry', { entryId })).draftVersion, null);
  assert.equal(S('save_draft', content(5000, { entryId, draftVersion: first.draftVersion })).error, 'not_a_draft');
  assert.equal(S('save_draft', content(5000, { entryId, draftVersion: 3 })).ok, false);
  const mine = ok(S('save_draft', content(5000))).entryId;
  for (const bad of ['', 3, null]) assert.equal(S('delete_draft', { entryId: mine, draftVersion: bad, idempotencyKey: 'dv-bad' }).error, 'invalid_input', JSON.stringify(bad));
});

test('a retry with its key answers what it answered, also after the draft moved on', () => {
  const { S, A, content, rows } = book();
  const { entryId, draftVersion } = ok(S('save_draft', content(5000)));
  const call = content(5100, { entryId, draftVersion });
  const answer = ok(S('save_draft', call));
  ok(A('save_draft', content(7000, { entryId, draftVersion: answer.draftVersion })));
  const before = rows();
  assert.equal(ok(S('save_draft', call)).entryId, entryId);
  assert.equal(rows(), before, 'the retry wrote nothing over the newer draft');
});

test('a Vorschlag to book a draft carries the view of who filed it: approved while it stands, refused once the draft moved', () => {
  const { fx, db, S, A, content } = book();
  const approve = (actionId) => getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
  const file = (entryId, amount, extra = {}) => {
    const d = A('post_entry', content(amount, { entryId, source: 'manual', ...extra }));
    assert.equal(d.drafted, true, JSON.stringify(d).slice(0, 400));
    return d.actionId;
  };
  // The agent's own draft, without a version: the person who approves is not the writer, the agent is.
  const own = ok(A('save_draft', content(3000))).entryId;
  ok(approve(file(own, 3000)));
  assert.equal(db.prepare('SELECT status FROM journal_entry WHERE id = ?').get(own).status, 'posted');
  // The person changed it after the agent filed: the approval books nothing over it.
  const other = ok(A('save_draft', content(4000)));
  const filed = file(other.entryId, 4000, { draftVersion: other.draftVersion });
  ok(S('save_draft', content(4500, { entryId: other.entryId, draftVersion: other.draftVersion })));
  assert.equal(approve(filed).ok, false);
  assert.equal(db.prepare('SELECT status FROM journal_entry WHERE id = ?').get(other.entryId).status, 'draft');
  // A person's draft without a version is refused when it is filed, never queued.
  assert.equal(A('post_entry', content(4500, { entryId: other.entryId, source: 'manual' })).error, 'draft_changed');
});

test('§H-TENANT: a draft of another workspace is not found, whatever version is named, and stays as it was', () => {
  const { fx, S, content, rows } = book();
  const { entryId, draftVersion } = ok(S('save_draft', content(5000)));
  const other = createWorkspace(fx.deps, { name: 'Nachbar AG' }).workspaceId;
  const acc = (number) => fx.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, number).id;
  const before = rows();
  for (const named of [{}, { draftVersion }]) {
    const lines = [{ account: acc('6500'), debit: 1 }, { account: acc('1020'), credit: 1 }];
    assert.equal(S('save_draft', content(1, { workspaceId: other, entryId, lines, ...named })).error, 'not_found');
    assert.notEqual(S('delete_draft', { workspaceId: other, entryId, ...named, idempotencyKey: 'dv-foreign' }).error, 'draft_changed');
    assert.notEqual(S('post_entry', content(1, { workspaceId: other, entryId, lines, source: 'manual', ...named })).error, 'draft_changed');
  }
  assert.equal(rows(), before);
});

test('every stored field of a draft moves its version, and no other workspace reads it', () => {
  const { fx, db, S, content } = book();
  const { entryId } = ok(S('save_draft', content(5000)));
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
  const ctxOf = (workspaceId) => makeContext(fx.deps.store, { workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
  const ctx = ctxOf(fx.workspaceId);
  const line = db.prepare('SELECT MIN(rowid) AS id FROM journal_line WHERE entry_id = ?').get(entryId).id;
  const seen = new Set([draftVersionOf(ctx, entryId)]);
  const columns = { account_id: 'x', cost_center_id: 'x', debit_minor: 7, credit_minor: 7, currency: 'EUR', tax_code: 'x', tax_base_minor: 7, tax_amount_minor: 7, supply_date: '2026-01-02', ic_partner_company: 'x', project_id: 'x' };
  for (const [column, value] of Object.entries(columns)) {
    db.prepare(`UPDATE journal_line SET ${column} = ? WHERE rowid = ?`).run(value, line);
    const now = draftVersionOf(ctx, entryId);
    assert.equal(seen.has(now), false, column);
    seen.add(now);
  }
  const other = ctxOf(createWorkspace(fx.deps, { name: 'Nachbar AG' }).workspaceId);
  assert.equal(draftVersionOf(other, entryId), null);
  assert.equal(draftRefusal(other, { entryId, draftVersion: 'x' }), null, 'not even that it exists');
});

test('a Vorschlag nobody could approve is refused when it is filed: a deletion and a Vorlage over somebody else\'s draft', () => {
  const { db, S, A, acc, content } = book();
  const { entryId, draftVersion } = ok(S('save_draft', content(5000)));
  const filed = () => db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n;
  const before = filed();
  refused(A('delete_draft', { entryId, idempotencyKey: 'dv-f1' }), 'version_missing');
  refused(A('delete_draft', { entryId, draftVersion: 'old', idempotencyKey: 'dv-f2' }), 'other_version');
  const leg = (number, side, amount) => ({ accountId: acc(number), taxCode: null, side, amount });
  const vorlage = ok(S('set_bank_standard', { scope: 'manual', label: 'Büro', legs: [leg('6500', 'debit', { kind: 'ask', label: 'Aufwand' }), leg('1020', 'credit', { kind: 'rest' })], idempotencyKey: 'dv-v' })).standard;
  const template = { standardId: vorlage.id, asks: { 0: 4000 } };
  const byTemplate = (extra) => A('post_entry', { entryId, date: '2026-03-01', source: 'manual', template, idempotencyKey: `dv-t${JSON.stringify(extra).length}`, ...extra });
  refused(byTemplate({}), 'version_missing');
  refused(byTemplate({ draftVersion: 'old' }), 'other_version');
  assert.equal(filed(), before, 'nothing was queued');
  assert.equal(byTemplate({ draftVersion }).drafted, true);
  assert.equal(A('delete_draft', { entryId, draftVersion, idempotencyKey: 'dv-f3' }).drafted, true);
});

test('saving a draft unchanged takes no Vorschlag down; its own seat writing on after filing does', () => {
  const { fx, S, A, db, content } = book();
  const approve = (actionId) => getAction('approve_drafted_action').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
  const file = (entryId, amount) => A('post_entry', content(amount, { entryId, source: 'manual' })).actionId;
  const later = (ms) => {
    const at = new Date(Date.parse(fx.deps.clock.now()) + ms).toISOString();
    fx.deps.clock = { ...fx.deps.clock, now: () => at };
  };
  const one = ok(A('save_draft', content(3000)));
  const first = file(one.entryId, 3000);
  later(1000);
  ok(S('save_draft', content(3000, { entryId: one.entryId, draftVersion: one.draftVersion })));
  assert.equal(db.prepare('SELECT created_by FROM journal_entry WHERE id = ?').get(one.entryId).created_by, 'agent');
  ok(approve(first));
  const two = ok(A('save_draft', content(500)));
  const older = file(two.entryId, 500);
  later(2000);
  ok(A('save_draft', content(700, { entryId: two.entryId })));
  assert.equal(approve(older).ok, false, 'what was filed is older than the draft');
  assert.equal(db.prepare('SELECT status FROM journal_entry WHERE id = ?').get(two.entryId).status, 'draft');
});
