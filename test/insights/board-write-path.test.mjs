// @ts-check
/**
 * D303 point 5, the re-critic's class (20.12.2026): EVERY PATH THAT WRITES THE PERSON'S BOARD refuses an agent's
 * unmarked change. The board (`insights.board`) carries the marks that show the agent's new and changed charts until
 * the person has seen them, so an agent writes it only through the `insights_*` verbs, which mark its every change:
 *
 * - `prefs_set { key: 'insights.board', forPerson }` with the marks cleared, the origin forged or a chart dropped;
 * - `prefs_reset` by key and by area (`insights`), with and without forPerson;
 * - the configuration package (G23) carries no person preference at all, and `config_apply` is a person's act;
 * - the internal write path (`prefsSetThrough`) is called from `src/core/insights/board.ts` alone, and takes only
 *   the keys written through their own verbs.
 *
 * The person keeps every path: their own `prefs_set` and `prefs_reset` of the board still work.
 * Synthetic data only (`./support.mjs`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { AGENT_MAY_SET_PREFS, AGENT_WRITES_THROUGH } from '../../dist/core/customization/prefDefs/index.js';
import { prefsSetThrough } from '../../dist/core/customization/prefs.js';
import { world } from './support.mjs';

/** The agent's board: one chart of its own, marked new, and one person chart it changed. */
function marked() {
  const w = world();
  const agent = { ...w.deps, actor: 'agent' };
  const asAgent = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, ...input });
  const added = asAgent('insights_chart_add', { chart: { measure: 'liquidity' }, forPerson: 'studio' });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(asAgent('insights_chart_update', { chartId: 'marge', changes: { type: 'bar' }, forPerson: 'studio' }).ok, true);
  const board = () => w.call('insights_board_get');
  assert.deepEqual(board().marks, { new: 1, changed: 1 });
  return { w, asAgent, board, added };
}

test('D303 point 5: the board is written through its own verbs, never through prefs_set', () => {
  assert.equal(AGENT_MAY_SET_PREFS.has('insights.board'), false);
  assert.deepEqual([...(AGENT_WRITES_THROUGH.get('insights.board') ?? [])].sort(), ['insights_board_arrange', 'insights_chart_add', 'insights_chart_remove', 'insights_chart_update']);
  // The agent's last look stays its to set: it hides nothing.
  assert.equal(AGENT_MAY_SET_PREFS.has('insights.refresh_state'), true);
});

test('D303 point 5: prefs_set of the board as the agent is refused, whatever it writes', () => {
  const { asAgent, board } = marked();
  const charts = board().charts;
  const forged = [
    charts.map((/** @type {any} */ c) => { const { mark: _m, ...rest } = c; return { ...rest, origin: 'person' }; }),
    charts.slice(1),
    [],
  ];
  for (const value of forged) {
    const r = asAgent('prefs_set', { key: 'insights.board', value, forPerson: 'studio' });
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 200));
    assert.equal(r.error, 'pref_not_yours');
    assert.equal(r.reason, 'person_only');
    assert.ok(r.use.includes('insights_chart_update'), 'the refusal names the verbs to use');
  }
  const own = asAgent('prefs_set', { key: 'insights.board', value: [] });
  assert.equal(own.ok, false);
  assert.deepEqual(board().marks, { new: 1, changed: 1 }, 'nothing changed');
  assert.equal(board().charts.length, charts.length);
});

test('D303 point 5: prefs_reset of the board as the agent is refused by key; by area it leaves the board alone', () => {
  const { asAgent, board } = marked();
  const before = board().charts;
  const byKey = asAgent('prefs_reset', { key: 'insights.board', forPerson: 'studio' });
  assert.equal(byKey.ok, false);
  assert.equal(byKey.error, 'pref_not_yours');
  // By area the agent reaches only its own last look: the board stays, marks and all.
  const byArea = asAgent('prefs_reset', { area: 'insights', forPerson: 'studio' });
  assert.equal(byArea.ok, true, JSON.stringify(byArea));
  assert.ok(!byArea.reset.includes('insights.board'), JSON.stringify(byArea));
  assert.deepEqual(board().marks, { new: 1, changed: 1 });
  assert.deepEqual(board().charts.map((/** @type {any} */ c) => c.id), before.map((/** @type {any} */ c) => c.id));
  // Without forPerson the agent's own rows: refused, it must name the person.
  assert.equal(asAgent('prefs_reset', { area: 'insights' }).ok, false);
  assert.equal(asAgent('prefs_reset', { key: 'insights.board' }).ok, false);
});

test('D303 point 5: the person keeps prefs_set and prefs_reset of their own board', () => {
  const { w, board } = marked();
  const charts = board().charts.slice(0, 3);
  const set = w.call('prefs_set', { key: 'insights.board', value: charts });
  assert.equal(set.ok, true, JSON.stringify(set).slice(0, 200));
  assert.equal(board().charts.length, 3);
  assert.equal(w.call('prefs_reset', { key: 'insights.board' }).ok, true);
  assert.equal(board().starter, true);
});

test('D303 point 5: the configuration package carries no person preference, so it cannot write a board', () => {
  const dir = 'src/core/customization/package';
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    assert.ok(!/person_workspace_pref|person_pref\b|prefsSet|prefsReset|insights\.board/.test(text), `${f} writes a person preference`);
  }
});

test('D303 point 5: the internal write path takes only the board, and only the two board modules call it', () => {
  const { w } = marked();
  const r = prefsSetThrough(w.ctx, { key: 'appearance.theme', value: 'dark' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_written_through');
  /** @param {string} d @returns {string[]} */
  const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : n.endsWith('.ts') ? [join(d, n)] : []));
  const callers = walk('src').filter((f) => /prefsSetThrough\(/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(callers.sort(), ['src/core/customization/prefs.ts', 'src/core/insights/board.ts', 'src/core/settlement/turnoverBoard.ts']);
});

test('D303 point 5: an agent with a narrower role keeps every chart of the person it cannot read', () => {
  const w = world();
  const role = w.call('define_role', { name: 'Nur Verkauf', capabilities: ['read_sales'], idempotencyKey: 'bw-role' });
  assert.equal(role.ok, true, JSON.stringify(role));
  assert.equal(w.call('invite_member', { email: 'bw@muster.ch', role: role.roleId, idempotencyKey: 'bw-inv' }).ok, true);
  const seat = w.call('list_members').members.find((/** @type {any} */ m) => m.actorId === 'agent');
  assert.ok(seat, 'the agent is a member of the book');
  assert.equal(w.call('set_role', { memberId: seat.memberId, role: role.roleId, idempotencyKey: 'bw-narrow' }).ok, true);
  const agent = { ...w.deps, actor: 'agent' };
  const asAgent = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, forPerson: 'studio', ...input });
  const person = () => w.call('insights_board_get');
  const all = person().charts.map((/** @type {any} */ c) => c.id);
  // The agent is shown only what its role reads, and may name nothing else.
  const its = asAgent('insights_board_get', {}).charts.map((/** @type {any} */ c) => c.id);
  assert.ok(its.length > 0 && its.length < all.length, `${its.length} of ${all.length}`);
  assert.equal(asAgent('insights_chart_update', { chartId: 'umsatz', changes: { type: 'line' } }).error, 'chart_not_found');
  assert.equal(asAgent('insights_board_arrange', { sizes: [{ chartId: 'umsatz', w: 12 }] }).error, 'chart_not_found');
  assert.equal(asAgent('insights_chart_remove', { chartId: 'umsatz' }).removed, false);
  // Its first change stores the person's whole board, not its own narrow view of it.
  const added = asAgent('insights_chart_add', { chart: { measure: 'ar_aging', groupBy: 'none', title: 'Debitoren gesamt' } });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(person().charts.map((/** @type {any} */ c) => c.id), [added.chart.id, ...all]);
  // A reorder of what it is shown leaves every other chart at its place.
  const shownNow = asAgent('insights_board_get', {}).charts.map((/** @type {any} */ c) => c.id);
  const arranged = asAgent('insights_board_arrange', { order: [...shownNow].reverse() });
  assert.equal(arranged.ok, true, JSON.stringify(arranged));
  const after = person().charts.map((/** @type {any} */ c) => c.id);
  assert.equal(after.length, all.length + 1);
  for (const [i, id] of [added.chart.id, ...all].entries()) if (!shownNow.includes(id)) assert.equal(after[i], id, `${id} kept its place`);
  // explain_permission says what the call does.
  const said = asAgent('explain_permission', { verb: 'insights_chart_update', input: { chartId: 'umsatz', changes: { type: 'line' }, forPerson: 'studio' } });
  assert.equal(said.ok, true, JSON.stringify(said));
  assert.equal(said.verdict, 'refuse');
});

test('D303: explain_permission says what every Insights write answers the agent: no person named, the owner’s switch off', () => {
  const w = world();
  const agent = { ...w.deps, actor: 'agent' };
  const run = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, ...input });
  /** @type {Array<[string, Record<string, any>]>} */
  const calls = [
    ['insights_chart_add', { chart: { measure: 'revenue', groupBy: 'quarter', title: 'Umsatz je Quartal' } }],
    ['insights_chart_update', { chartId: 'umsatz', changes: { type: 'line' } }],
    ['insights_board_arrange', { sizes: [{ chartId: 'umsatz', w: 12 }] }],
    ['insights_refresh_mark', {}],
  ];
  /** @param {any} input @param {string} reason */
  const both = (input, reason) => {
    for (const [verb, args] of calls) {
      const said = run('explain_permission', { verb, input: { ...args, ...input } });
      assert.equal(said.ok, true, JSON.stringify(said));
      assert.equal(said.verdict, 'refuse', `${verb} ${reason}: ${JSON.stringify(said).slice(0, 200)}`);
      assert.equal(said.refusal.reason, reason, verb);
      const real = run(verb, { ...args, ...input });
      assert.equal(real.ok, false, `${verb}: ${JSON.stringify(real).slice(0, 200)}`);
      assert.equal(real.reason, reason, `${verb}: the call answers what explain_permission said`);
    }
  };
  // No forPerson: the agent must name the person.
  both({}, 'name_the_person');
  // The owner switches agent.may_set_person_prefs off: refused not_granted, predicted the same.
  assert.equal(w.call('settings_set', { key: 'agent.may_set_person_prefs', value: 'off', reason: 'Nicht hier', idempotencyKey: 'bw-off' }).ok, true);
  both({ forPerson: 'studio' }, 'not_granted');
  assert.deepEqual(w.call('insights_board_get').marks, { new: 0, changed: 0 }, 'nothing was written');
});

test('D303: an agent-chosen id never reveals or overwrites a chart the agent may not read', () => {
  const w = world();
  const role = w.call('define_role', { name: 'Nur Verkauf', capabilities: ['read_sales'], idempotencyKey: 'bw-role2' });
  assert.equal(w.call('invite_member', { email: 'bw2@muster.ch', role: role.roleId, idempotencyKey: 'bw-inv2' }).ok, true);
  const seat = w.call('list_members').members.find((/** @type {any} */ m) => m.actorId === 'agent');
  assert.equal(w.call('set_role', { memberId: seat.memberId, role: role.roleId, idempotencyKey: 'bw-narrow2' }).ok, true);
  const agent = { ...w.deps, actor: 'agent' };
  const asAgent = (/** @type {string} */ name, /** @type {any} */ input) => /** @type {any} */ (getAction(name)).run(agent, { workspaceId: w.workspaceId, forPerson: 'studio', ...input });
  const umsatz = w.call('insights_board_get').charts.find((/** @type {any} */ c) => c.id === 'umsatz');
  assert.ok(umsatz, 'the person has «umsatz»; the agent may not read it');
  const chart = { id: 'umsatz', measure: 'ar_aging', groupBy: 'none', title: 'Debitoren gesamt' };
  const added = asAgent('insights_chart_add', { chart });
  assert.equal(added.ok, true, `a clash with a hidden id is no refusal: ${JSON.stringify(added).slice(0, 200)}`);
  assert.equal(added.added, true);
  assert.notEqual(added.chart.id, 'umsatz', 'the hidden chart keeps its id');
  // The person's «umsatz» is untouched, and the agent's chart sits beside it.
  const board = w.call('insights_board_get').charts;
  assert.deepEqual(board.find((/** @type {any} */ c) => c.id === 'umsatz'), umsatz);
  assert.ok(board.some((/** @type {any} */ c) => c.id === added.chart.id && c.measure === 'ar_aging'));
  // A replay finds the same chart: no second one.
  const again = asAgent('insights_chart_add', { chart });
  assert.equal(again.added, false);
  assert.equal(again.chart.id, added.chart.id);
  assert.equal(w.call('insights_board_get').charts.length, board.length);
  // A chart the agent may not read is not one it can add, and explain_permission says so.
  const hidden = { measure: 'revenue', groupBy: 'month' };
  assert.equal(asAgent('insights_chart_add', { chart: hidden }).error, 'permission_denied');
  const said = asAgent('explain_permission', { verb: 'insights_chart_add', input: { chart: hidden, forPerson: 'studio' } });
  assert.equal(said.verdict, 'refuse');
});
