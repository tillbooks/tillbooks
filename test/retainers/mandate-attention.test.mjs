// @ts-nocheck
/**
 * D234 W1, the Mandat Pendenzen (B04 US-B04.14 and US-B04.23): a failed period is listed until it drafts; a
 * running period at `retainers.alert_percent` (80) of its hours shows once, naming the period; 0 turns the
 * warning off. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { retainerAttentionProvider } from '../../dist/core/retainers/attentionProvider.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { w0World, mandat, approvedEntry } from './w0-support.mjs';

const items = (w) => retainerAttentionProvider.list(w.ctx, { limit: 50 });

test('the queue is registered', () => {
  assert.ok(ATTENTION_PROVIDERS.some((p) => p.queueId === 'retainer_attention'));
});

test('a failed period is a Pendenz until it drafts', () => {
  const w = w0World({ tag: 'ma1' });
  const id = mandat(w, { name: 'Treuhandmandat' });
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(id);
  w.call('retainer_run_due', {});
  const failed = items(w).filter((i) => i.titleKey === 'attention.item.retainerRunFailed.title');
  assert.deepEqual(failed.map((i) => [i.titleParams.mandat, i.titleParams.period, i.reasonCode]), [['Treuhandmandat', '2026-06', 'invalid_input']]);
  assert.equal(retainerAttentionProvider.count(w.ctx), items(w).length);
  w.store.db.prepare("UPDATE retainer SET tax_code = 'UST81' WHERE id = ?").run(id);
  w.call('retainer_run_due', {});
  assert.equal(items(w).filter((i) => i.titleKey === 'attention.item.retainerRunFailed.title').length, 0);
});

test('80 % of the running period shows once with its period; below it, or at 0, nothing', () => {
  const w = w0World({ tag: 'ma2' });
  mandat(w, { includedHours: 2 });
  w.call('retainer_generate_invoice', { retainerId: w.store.db.prepare('SELECT id FROM retainer WHERE workspace_id = ?').get(w.workspaceId).id, periodKey: '2026-06', idempotencyKey: 'ma2-g6' });
  approvedEntry(w, 60, '2026-07-06');
  assert.equal(items(w).length, 0, '50 % is below the threshold');
  approvedEntry(w, 40, '2026-07-07');
  const hot = items(w);
  assert.equal(hot.length, 1);
  assert.equal(hot[0].titleKey, 'attention.item.retainerThreshold.title');
  assert.deepEqual([hot[0].titleParams.period, hot[0].titleParams.percent], ['2026-07', 83]);
  const off = settingsSet(w.ctx, { key: 'retainers.alert_percent', value: 0, idempotencyKey: 'ma2-off' });
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.equal(items(w).length, 0, 'off');
});
