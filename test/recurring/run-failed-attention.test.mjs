// @ts-nocheck
/**
 * D234 W3, A12 US-A12.28 (run-failed): a Serie whose latest run failed is a Pendenz with its code and a jump; it
 * leaves by itself once a later run settles the period. Synthetic book (registered, so a code-less line fails).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, serie, tick } from './w2-support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';

const items = (w) => recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 20 });

test('a failed run is a Pendenz naming the Serie, the period and the code; it clears when the next run drafts', () => {
  const w = world('rf1', { registered: true });
  const s = serie(w, { name: 'Gartenpflege Lindenhof' });
  assert.deepEqual(items(w), [], 'no failure, no Pendenz');
  // A Serie from before W0's fix: its line lost the code, so the tick settles the period failed.
  const good = w.deps.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE id = ?').get(s.id).lines_json;
  w.deps.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(JSON.stringify([{ description: 'Gartenpflege', unitPriceMinor: 42000 }]), s.id);
  tick(w, '2026-07-16');
  const listed = items(w);
  assert.equal(listed.length, 1, JSON.stringify(listed));
  assert.equal(listed[0].titleKey, 'attention.item.recurringRunFailed.title');
  assert.deepEqual(listed[0].titleParams, { serie: 'Gartenpflege Lindenhof', period: '2026-07-01', code: 'invalid_input' });
  assert.deepEqual(listed[0].deepLink, { route: '/recurring', params: { schedule: s.id } });
  assert.equal(recurringAttentionProvider.count(wiredContext(w.deps, w.workspaceId)), 1);
  // Corrected, the next tick drafts the period and the Pendenz leaves by itself.
  w.deps.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(good, s.id);
  tick(w, '2026-07-17');
  assert.deepEqual(items(w), []);
});

// D234 W3 (US-A12.25, life-ending-soon): an end within recurring.ending_soon_days is a Pendenz; a changed end re-arms it.
test('a Serie ending within 30 days is a Pendenz naming its end; beyond the days it is not; the setting widens it', () => {
  const w = world('rf2');
  const s = serie(w, { name: 'Winterdienst', anchorDate: '2026-08-01', endDate: '2026-08-10' });
  const at = (day) => recurringAttentionProvider.list(wiredContext({ ...w.deps, clock: { now: () => `${day}T09:00:00.000Z` } }, w.workspaceId), { limit: 20 });
  assert.deepEqual(at('2026-07-01'), [], '40 days ahead: not yet');
  const soon = at('2026-07-16');
  assert.deepEqual(soon.map((i) => [i.titleKey, i.titleParams.date, i.entityId]), [['attention.item.recurringEndingSoon.title', '2026-08-10', `${s.id}:2026-08-10:ending`]]);
  w.deps.store.db
    .prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'recurring.ending_soon_days', '45', '2026-07-01T09:00:00.000Z', 'owner')")
    .run(w.workspaceId);
  assert.equal(at('2026-07-01').length, 1, 'with 45 days it shows from 01.07.2026');
  // A Serie whose count leaves one invoice shows by that invoice's day.
  const w2 = world('rf3');
  serie(w2, { anchorDate: '2026-08-01', maxOccurrences: 1 });
  assert.equal(recurringAttentionProvider.list(wiredContext(w2.deps, w2.workspaceId), { limit: 20 })[0]?.titleParams.date, '2026-08-01');
});
