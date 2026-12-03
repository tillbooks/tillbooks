// @ts-nocheck
/**
 * D234 W0, A12 US-A12.5 (row ser-vat): in a VAT-registered book every Serie line bills with a VAT code. The one
 * generated-line chokepoint (shared with B04 US-B04.6) refuses a line without a code at create and update
 * (`invalid_input`, field `lines[n].taxCode`), fills a line with an item from the item's code at save, and makes
 * the tick settle a stored Serie without a code as `failed` with that code on the run row, drafting nothing and
 * keeping `next_run_date`. A book that is not registered keeps today's behaviour. Synthetic (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function world(seed, { registered = true } = {}) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  assert.equal(call(deps, 'vat_seed_defaults', { workspaceId }).ok, true);
  if (registered) deps.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  const contact = call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: `${seed}-c` });
  assert.equal(contact.ok, true);
  return { deps, workspaceId, accId, contactId: contact.contact.id };
}

const base = (w, seed, lines) => ({
  workspaceId: w.workspaceId,
  contactId: w.contactId,
  lines,
  interval: 'monthly',
  anchorDate: '2026-07-01',
  idempotencyKey: `${seed}-s`,
});

test('a registered book refuses a Serie line without a code at create, naming lines[n].taxCode', () => {
  const w = world('sv1');
  const res = call(w.deps, 'create_recurring_schedule', base(w, 'sv1', [
    { description: 'Gartenpflege', unitPriceMinor: 50000, taxCode: 'UST81' },
    { description: 'Pflanzen', unitPriceMinor: 10000 },
  ]));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid_input');
  assert.equal(res.field, 'lines[2].taxCode');
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM recurring_schedule WHERE workspace_id = ?').get(w.workspaceId).n, 0);
});

test('the not-taxable code satisfies "required"; an empty string does not', () => {
  const w = world('sv2');
  const ok = call(w.deps, 'create_recurring_schedule', base(w, 'sv2', [{ description: 'Beratung Lyon', unitPriceMinor: 50000, taxCode: 'none' }]));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const empty = call(w.deps, 'create_recurring_schedule', base(w, 'sv2b', [{ description: 'Beratung', unitPriceMinor: 50000, taxCode: '' }]));
  assert.equal(empty.field, 'lines[1].taxCode');
});

test('a line with an item and no code takes the item code at save', () => {
  const w = world('sv3');
  const item = call(w.deps, 'create_item', { workspaceId: w.workspaceId, name: 'Gartenberatung', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST26', idempotencyKey: 'sv3-i' });
  assert.equal(item.ok, true, JSON.stringify(item));
  const res = call(w.deps, 'create_recurring_schedule', base(w, 'sv3', [{ itemId: item.item.id, description: 'Gartenberatung', unitPriceMinor: 12000 }]));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.schedule.lines[0].taxCode, 'UST26');
});

test('update refuses lines without a code too, and writes nothing', () => {
  const w = world('sv4');
  const s = call(w.deps, 'create_recurring_schedule', base(w, 'sv4', [{ description: 'Beratung', unitPriceMinor: 50000, taxCode: 'UST81' }]));
  const upd = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.schedule.id, patch: { lines: [{ description: 'Beratung', unitPriceMinor: 60000 }] } });
  assert.equal(upd.error, 'invalid_input');
  assert.equal(upd.field, 'lines[1].taxCode');
  const stored = JSON.parse(w.deps.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE id = ?').get(s.schedule.id).lines_json);
  assert.equal(stored[0].unitPriceMinor, 50000);
});

test('the tick drafts nothing for a stored Serie without a code: failed run row with the code, cursor kept, retried after the fix', () => {
  const w = world('sv5');
  const s = call(w.deps, 'create_recurring_schedule', base(w, 'sv5', [{ description: 'Beratung', unitPriceMinor: 50000, taxCode: 'UST81' }]));
  // A Serie from before the fix: its line lost the code.
  w.deps.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(JSON.stringify([{ description: 'Beratung', unitPriceMinor: 50000 }]), s.schedule.id);
  const tick = call(w.deps, 'run_due_recurring', { workspaceId: w.workspaceId, asOf: '2026-07-16' });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  const docs = () => w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.workspaceId).n;
  assert.equal(docs(), 0, 'no 0% draft');
  const run = w.deps.store.db.prepare('SELECT outcome, error, document_id FROM recurring_run_log WHERE schedule_id = ?').all(s.schedule.id);
  assert.deepEqual(run, [{ outcome: 'failed', error: 'invalid_input', document_id: null }]);
  assert.equal(w.deps.store.db.prepare('SELECT next_run_date FROM recurring_schedule WHERE id = ?').get(s.schedule.id).next_run_date, '2026-07-01', 'cursor kept');
  // Corrected, the next tick bills the period, once.
  const fixed = call(w.deps, 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.schedule.id, patch: { lines: [{ description: 'Beratung', unitPriceMinor: 50000, taxCode: 'UST81' }] } });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  call(w.deps, 'run_due_recurring', { workspaceId: w.workspaceId, asOf: '2026-07-16' });
  call(w.deps, 'run_due_recurring', { workspaceId: w.workspaceId, asOf: '2026-07-16' });
  assert.equal(docs(), 1, 'billed once, idempotent');
});

test('a book that is not registered still saves and bills a line without a code (today)', () => {
  const w = world('sv6', { registered: false });
  const s = call(w.deps, 'create_recurring_schedule', base(w, 'sv6', [{ description: 'Beratung', unitPriceMinor: 50000 }]));
  assert.equal(s.ok, true, JSON.stringify(s));
  const tick = call(w.deps, 'run_due_recurring', { workspaceId: w.workspaceId, asOf: '2026-07-16' });
  assert.equal(tick.ok, true);
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.workspaceId).n, 1);
});
