// @ts-nocheck
/**
 * M-P3 (US-B00.13): a changed project budget leaves a trace with the old and the new figure. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(seed, deps = freshDeps()) {
  const { workspaceId } = mintWorkspace(deps, 'Atelier Lindenhof GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const contact = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Moser AG', idempotencyKey: `${seed}-c` });
  assert.equal(contact.ok, true, JSON.stringify(contact));
  const made = call('project_create', { name: 'Gartenhalle', code: `G-${seed}`, contactId: contact.contact.id, budgetMinor: 500000, budgetHours: 40, idempotencyKey: `${seed}-p` });
  assert.equal(made.ok, true, JSON.stringify(made));
  const projectId = made.project.id;
  const update = (patch, key) => call('project_update', { projectId, patch, idempotencyKey: `${seed}-${key}` });
  const trail = () => call('project_get', { projectId }).project.budgetChanges;
  return { deps, workspaceId, call, projectId, update, trail };
}
const what = (trail) => (trail ?? []).map((c) => c.changes);

test('every change of the budget is kept with both figures, newest first; another change is none', () => {
  const w = world('trail');
  assert.equal(w.trail(), undefined, 'a budget nobody changed has no trail');
  assert.equal(w.update({ budgetMinor: 650000 }, 'a').ok, true);
  assert.equal(w.update({ budgetMinor: 720000, budgetHours: 52.5 }, 'b').ok, true);
  assert.equal(w.update({ name: 'Gartenhalle Süd', budgetMinor: 720000 }, 'c').ok, true);
  assert.deepEqual(what(w.trail()), [
    { budgetMinor: [650000, 720000], budgetMinutes: [2400, 3150] },
    { budgetMinor: [500000, 650000] },
  ]);
  assert.deepEqual(Object.keys(w.trail()[0]).sort(), ['actor', 'at', 'changes']);
  const audit = w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'budget_change'").get(w.workspaceId, w.projectId).n;
  assert.equal(audit, 2);
});

test('the same key twice is one row, a refused change none, and the trail cannot be rewritten', () => {
  const w = world('once');
  assert.equal(w.update({ budgetMinor: 650000 }, 'a').ok, true);
  assert.equal(w.update({ budgetMinor: 650000 }, 'a').ok, true);
  assert.equal(w.update({ budgetMinor: -1 }, 'b').ok, false);
  assert.equal(w.trail().length, 1);
  assert.throws(() => w.deps.store.db.prepare('UPDATE project_budget_change SET actor = ?').run('x'), /append-only/);
  assert.equal(w.call('project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: 'once-act' }).ok, true);
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM project_budget_change').run(), /append-only/);
});

test('a draft project goes with its trail, and one book never reads the trail of another', () => {
  const w = world('gone');
  const other = world('other', w.deps);
  assert.equal(w.update({ budgetMinor: 100 }, 'a').ok, true);
  w.deps.store.db.prepare('INSERT INTO project_budget_change (id, workspace_id, project_id, changes, actor, at) VALUES (?, ?, ?, ?, ?, ?)').run('foreign', other.workspaceId, w.projectId, '{}', 'x', '2026-01-01T00:00:00.000Z');
  assert.equal(w.trail().length, 1);
  w.deps.store.db.exec("DELETE FROM project_budget_change WHERE id = 'foreign'");
  const gone = w.call('project_delete', { projectId: w.projectId, idempotencyKey: 'gone-d' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
});
