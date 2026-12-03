// @ts-nocheck
/**
 * D235 critic round 5 (25.11.2026), fixed by class: the Serie / Mandat year-end proposal (D234 US-A12.37) gives a
 * retired (discarded or reversed) accrual a fresh key, so a re-run drafts a new Abgrenzung instead of answering ok
 * with the retired row. A live draft still replays. Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled } from './w2-support.mjs';

function yearlySerie(seed) {
  const w = world(seed);
  const res = call(w.deps, 'set_creditor_profile', {
    workspaceId: w.workspaceId,
    creditorName: 'Atelier Feldmann GmbH',
    address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-10-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 240000 }] });
  tick(w, '2026-10-01');
  const doc = settled(w, s.id)[0].document_id;
  const issued = call(on(w, '2026-10-01'), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: doc, idempotencyKey: `${seed}-iss` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  return w;
}
const prop = (w) => {
  const res = call(on(w, '2027-01-05'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.proposals[0];
};
const run = (w, verb, input) => call(on(w, '2027-01-05'), verb, { workspaceId: w.workspaceId, ...input });
const must = (w, verb, input) => {
  const res = run(w, verb, input);
  assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
  return res;
};

test('recurring: draft, discard, re-run: the proposal drafts a NEW accrual', () => {
  const w = yearlySerie('yer1');
  const p = prop(w);
  const a = must(w, 'accrual_create', p.accrualCreate);
  assert.equal(must(w, 'accrual_create', prop(w).accrualCreate).accrual.id, a.accrual.id, 'a live draft replays');
  must(w, 'accrual_discard', { accrualId: a.accrual.id, reason: 'falsch', idempotencyKey: 'yer1-dis' });
  const b = must(w, 'accrual_create', prop(w).accrualCreate);
  assert.notEqual(b.accrual.id, a.accrual.id);
  assert.equal(b.accrual.status, 'draft');
});

test('recurring: post, reverse, re-run: the proposal drafts a NEW accrual', () => {
  const w = yearlySerie('yer2');
  const a = must(w, 'accrual_create', prop(w).accrualCreate);
  must(w, 'accrual_post', { accrualId: a.accrual.id, idempotencyKey: 'yer2-post' });
  must(w, 'accrual_reverse', { accrualId: a.accrual.id, reason: 'falsches Bilanzkonto', idempotencyKey: 'yer2-rev' });
  const b = must(w, 'accrual_create', prop(w).accrualCreate);
  assert.notEqual(b.accrual.id, a.accrual.id);
  assert.equal(b.accrual.status, 'draft');
});
