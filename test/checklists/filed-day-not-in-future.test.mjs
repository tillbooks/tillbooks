// V7 (benchmark of 23.12.2026): «Eingereicht am» took a day in the future as the day of filing. A day after today, by the
// book's own calendar (`time.zone`), is refused with a sentence of its own and nothing is recorded; today is taken.
// Every company and figure here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function filed(now, zone) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Beispiel GmbH', 'v7');
  let n = 0;
  const call = (verb, input) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `v7-${(n += 1)}`, ...input });
  const must = (verb, input) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  if (zone !== undefined) must('settings_set', { key: 'time.zone', value: zone });
  must('vat_seed_defaults', {});
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('update_company_profile', { name: 'Beispiel GmbH', uid: 'CHE-116.281.271' });
  const { runId } = must('checklist_start', { templateId: 'vat_period', period: '2026-Q2' });
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) must('checklist_item_complete', { runId, itemId });
  deps.clock = { now: () => now };
  const attest = (ref) => call('checklist_item_complete', { runId, itemId: 'eportal_filed', evidence: { kind: 'filed_attestation', ref } });
  const signoffs = () => deps.store.db.prepare("SELECT COUNT(*) AS n FROM checklist_signoff WHERE workspace_id = ? AND kind = 'filed_attestation'").get(workspaceId).n;
  const at = (moment) => (deps.clock = { now: () => moment });
  const propose = (ref) => JSON.parse(callTool({ ...deps, actor: 'agent' }, 'checklist_item_complete', { workspaceId, runId, itemId: 'eportal_filed', evidence: { kind: 'filed_attestation', ref }, idempotencyKey: 'agent' }).content[0].text);
  return { attest, signoffs, at, propose, call, runId };
}

test('a day after today is refused and records nothing; today and an earlier day are taken', () => {
  const { attest, signoffs } = filed('2026-07-20T09:00:00.000Z');
  for (const day of ['2026-07-21', '2027-07-20', '9999-12-31']) {
    const r = attest(day);
    assert.deepEqual([r.ok, r.error, r.itemId, r.attestedOn, r.today], [false, 'attestation_in_future', 'eportal_filed', day, '2026-07-20']);
  }
  assert.equal(signoffs(), 0);
  const today = attest('2026-07-20');
  assert.equal(today.ok, true, JSON.stringify(today));
  assert.equal(today.item.signoff.evidenceRef, '2026-07-20');
  assert.equal(filed('2026-07-20T09:00:00.000Z').attest('2026-07-18').ok, true);
});

test('today is the day of the book: after midnight in Zurich the new day counts, in a UTC book not yet', () => {
  const late = '2026-07-20T22:30:00.000Z'; // 00:30 on the 21st in Zurich
  assert.equal(filed(late).attest('2026-07-21').ok, true);
  assert.equal(filed(late).attest('2026-07-22').error, 'attestation_in_future');
  assert.equal(filed(late, 'UTC').attest('2026-07-21').error, 'attestation_in_future');
});

test('a day refused too early is taken once it has come: the same key, and the proposal of an agent', () => {
  const direct = filed('2026-07-18T09:00:00.000Z');
  const again = () => direct.call('checklist_item_complete', { runId: direct.runId, itemId: 'eportal_filed', evidence: { kind: 'filed_attestation', ref: '2026-07-20' }, idempotencyKey: 'same' });
  assert.equal(again().error, 'attestation_in_future');
  direct.at('2026-07-20T09:00:00.000Z');
  assert.equal(again().ok, true);

  const { at, propose, call, signoffs } = filed('2026-07-18T09:00:00.000Z');
  const { actionId } = propose('2026-07-20');
  assert.ok(actionId);
  assert.equal(call('approve_drafted_action', { actionId }).error, 'attestation_in_future');
  assert.equal(signoffs(), 0);
  at('2026-07-21T09:00:00.000Z');
  const approved = call('approve_drafted_action', { actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(signoffs(), 1);
});

test('the dialog says it in a sentence, in both languages', () => {
  for (const locale of ['de-CH', 'en']) {
    const words = JSON.parse(readFileSync(new URL(`../../app/src/surfaces/Checklists/messages.${locale}.json`, import.meta.url), 'utf8'));
    assert.match(words.checklists.attest.inFuture ?? '', /\.$/);
  }
});
