/**
 * Who reads wages in Insights (critic of the cockpit's approval, round 1, L4; its probe P5b): the personnel measure asks
 * for `read_books` (`chartRequires`, src/core/insights/spec.ts), on the chart, on its drill and on a board. A seat that
 * reads sales only learns none of it; a seat that reads the books gets the figure the journal shows. Invented data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { world } from './support.mjs';

const JANUARY = { measure: 'personnel', groupBy: 'month', period: 'custom', from: '2026-01-01', to: '2026-01-31' };

/** @param {any} w @param {string[]} capabilities */
function seatOf(w, capabilities) {
  const key = capabilities.join('-');
  const role = w.call('define_role', { name: `Rolle ${key}`, capabilities, idempotencyKey: `wage-role-${key}` });
  assert.equal(role.ok, true, JSON.stringify(role));
  const invited = w.call('invite_member', { email: 'person@beispiel.ch', role: 'viewer', idempotencyKey: 'wage-invite' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  const agent = w.call('list_members').members.find((/** @type {any} */ m) => m.actorId === 'agent');
  const set = w.call('set_role', { memberId: agent.memberId, role: role.roleId, idempotencyKey: `wage-set-${key}` });
  assert.equal(set.ok, true, JSON.stringify(set));
  return (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, ...input });
}

test('a seat that reads sales only gets no wages: not the chart, not its drill, not on a board', () => {
  const sales = seatOf(world(), ['read_sales']);
  for (const res of [
    sales('insights_chart_data', { chart: JANUARY }),
    sales('insights_drill', { chart: JANUARY, series: 'current', key: '2026-01', limit: 50 }),
    sales('insights_chart_add', { chart: { measure: 'personnel', groupBy: 'month' }, forPerson: 'studio' }),
  ]) {
    assert.deepEqual([res.ok, res.error], [false, 'permission_denied'], JSON.stringify(res).slice(0, 300));
    assert.doesNotMatch(JSON.stringify(res), /\d{6}/, 'the refusal carries no figure');
  }
});

test('a seat that reads the books gets the wages the journal shows, to the Rappen', () => {
  const books = seatOf(world(), ['read_books']);
  const chart = books('insights_chart_data', { chart: JANUARY });
  assert.equal(chart.ok, true, JSON.stringify(chart).slice(0, 300));
  const drill = books('insights_drill', { chart: JANUARY, series: 'current', key: '2026-01', limit: 50 });
  const journal = books('list_journal', { from: '2026-01-01', to: '2026-01-31' });
  const wages = journal.entries.filter((/** @type {any} */ e) => e.description === 'Löhne');
  assert.equal(wages.length, 1);
  const paid = wages[0].total;
  assert.ok(paid > 0);
  assert.deepEqual([chart.series[0].values[0], drill.parts[0].totalMinor], [paid, paid]);
});
