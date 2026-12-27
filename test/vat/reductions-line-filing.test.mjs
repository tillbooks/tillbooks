/**
 * A07 §15: which way a filing keeps (`vat_mark_filed`, `reductionsLine`). As stated, else as the setting says, and refused
 * where the last recorded export says otherwise. Invented figures: 1'000.00 sold, 250.00 credited in Q3.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { evaluateValidation } from '../../dist/core/checklists/validations.js';
import { SETTING_PRESENTATION } from '../../dist/core/settings/presentation.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { secondWorkspace } from '../payments/support.mjs';
import { Q3, base, book, cancel, credit, invoice, must, ret, setLine } from './reductions-line-world.mjs';
import deVat from '../../app/src/surfaces/VatReturn/messages.de-CH.json' with { type: 'json' };
import enVat from '../../app/src/surfaces/VatReturn/messages.en.json' with { type: 'json' };

const JAN = '2027-01-15';
const WAYS = ['in_200', 'own_line'];
let n = 0;
const key = (tag) => `file235-${tag}-${(n += 1)}`;

/** The registry on this book, seen on one day by one actor. */
const depsOn = (t, day, actor = 'studio') => {
  const seen = t.on(day);
  return { store: t.store, clock: seen.clock, ids: t.ids, actor };
};
const call = (t, name, input, { day = JAN, actor, workspaceId = t.workspaceId } = {}) =>
  getAction(name).run(depsOn(t, day, actor), { workspaceId, ...input });
const mark = (t, input = {}, how) => call(t, 'vat_mark_filed', { period: '2026-Q3', idempotencyKey: key('m'), ...input }, how);
const stored = (t, workspaceId = t.workspaceId) =>
  t.store.db.prepare("SELECT vat_reductions_line AS v FROM period_lock WHERE workspace_id = ? AND reason = 'vat_filed' ORDER BY period").all(workspaceId).map((r) => r.v);
const wouldKeep = (t, how) => must(call(t, 'vat_period_checks', Q3, how), 'checks').reductions;

function creditedBook(opts, creditMinor = 25000) {
  const t = book(opts);
  const inv = invoice(t, '2026-07-02', [[100000, 'UST81']]);
  return { t, inv, cn: credit(t, '2026-07-10', inv, creditMinor) };
}

/** Walk the period's checklist to its export row, the way the /mwst screen records an export. */
function recordExport(t, day = '2026-10-05') {
  must(updateCompanyProfile(t.ctx, { uid: 'CHE-116.281.271' }), 'profile');
  const run = must(call(t, 'checklist_start', { templateId: 'vat_period', period: '2026-Q3', idempotencyKey: key('run') }, { day }), 'start');
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) {
    must(call(t, 'checklist_item_complete', { runId: run.runId, itemId, idempotencyKey: key('done') }, { day }), itemId);
  }
  return run.runId;
}

test('the stated way is kept and answered, whatever the setting says before and after', () => {
  for (const reductionsLine of WAYS) {
    const { t } = creditedBook();
    setLine(t, reductionsLine === 'in_200' ? 'own_line' : 'in_200');
    const answer = must(mark(t, { reductionsLine }), 'file');
    assert.equal(answer.reductionsLine, reductionsLine);
    assert.equal(answer.reductionsBaseMinor, 25000);
    assert.deepEqual(answer.locks.map((l) => l.period), ['2026-07', '2026-08', '2026-09']);
    assert.deepEqual(stored(t), [reductionsLine, reductionsLine, reductionsLine]);
    for (const later of WAYS) {
      setLine(t, later);
      assert.equal(base(ret(t, Q3), '235'), reductionsLine === 'own_line' ? 25000 : null);
      assert.equal(base(ret(t, Q3), '299'), 75000);
    }
  }
});

test('left out and no export recorded: the setting of the day', () => {
  for (const way of WAYS) {
    const { t } = creditedBook();
    setLine(t, way);
    assert.deepEqual(wouldKeep(t), { baseMinor: 25000, reductionsLine: way });
    assert.equal(must(mark(t), 'file').reductionsLine, way);
    assert.deepEqual(stored(t), [way, way, way]);
  }
});

/** The refusal names both ways with their 200 and 235, so the caller can compare them with the file that was sent. */
const WAY_FIGURES = {
  in_200: { reductionsLine: 'in_200', ziffer200Minor: 75000, ziffer235Minor: 0 },
  own_line: { reductionsLine: 'own_line', ziffer200Minor: 100000, ziffer235Minor: 25000 },
};
const restMark = (t, actor, input = {}) =>
  handleRest('vat_mark_filed', { workspaceId: t.workspaceId, period: '2026-Q3', idempotencyKey: key('rest'), ...input }, depsOn(t, JAN, actor)).body;
const allRows = (t) => ['period_lock', 'agent_action', 'audit_log', 'idempotency'].map((table) => {
  const known = t.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table);
  return known === undefined ? 0 : t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
});

test('the recorded export and the setting differ: nobody guesses, a person or an agent has to state the way', () => {
  for (const [sent, later] of [WAYS, [...WAYS].reverse()]) {
    const { t } = creditedBook();
    setLine(t, sent);
    recordExport(t);
    assert.deepEqual(wouldKeep(t), { baseMinor: 25000, reductionsLine: sent }, 'both name one way');
    setLine(t, later);
    assert.deepEqual(wouldKeep(t), { baseMinor: 25000, reductionsLine: null, recorded: sent, setting: later });
    const before = allRows(t);
    for (const refused of [mark(t), restMark(t, 'studio'), restMark(t, 'agent')]) {
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.error, 'reductions_line_needed');
      assert.deepEqual([refused.recorded, refused.setting], [WAY_FIGURES[sent], WAY_FIGURES[later]]);
      assert.equal(refused.drafted, undefined);
    }
    assert.deepEqual(stored(t), []);
    assert.deepEqual(allRows(t), before, 'nothing is written, no Vorschlag either');
    assert.equal(must(mark(t, { reductionsLine: later }), 'stated').reductionsLine, later);
    assert.equal(base(ret(t, Q3), '235'), later === 'own_line' ? 25000 : null);
    // The seal stands: asked again without a way, the call answers it and asks nothing.
    for (const way of [later, sent]) {
      setLine(t, way);
      assert.equal(must(mark(t), 'again').reductionsLine, later);
      assert.equal(must(restMark(t, 'agent'), 'an agent').drafted, true);
    }
  }
});

test('the difference asks nothing of a period without a reduction', () => {
  const t = book();
  invoice(t, '2026-07-02', [[100000, 'UST81']]);
  recordExport(t);
  setLine(t, 'own_line');
  assert.equal(wouldKeep(t), null);
  assert.equal(must(mark(t), 'file').reductionsBaseMinor, 0);
});

test('a second export under the new setting that is recorded settles it; the setting changed back opens it again', () => {
  const { t } = creditedBook();
  const runId = recordExport(t);
  setLine(t, 'own_line');
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) {
    must(call(t, 'checklist_item_complete', { runId, itemId, idempotencyKey: key('again') }, { day: '2026-10-06' }), itemId);
  }
  assert.deepEqual(wouldKeep(t), { baseMinor: 25000, reductionsLine: 'own_line' });
  setLine(t, 'in_200');
  assert.deepEqual([wouldKeep(t).reductionsLine, wouldKeep(t).recorded], [null, 'own_line']);
  assert.equal(must(mark(t, { reductionsLine: 'in_200' }), 'file').reductionsLine, 'in_200');
});

test('an export row that is not done is no record: skipped, it keeps its hash and still says nothing', () => {
  const { t } = creditedBook();
  const runId = recordExport(t);
  must(call(t, 'checklist_item_skip', { runId, itemId: 'ech0217_exported', idempotencyKey: key('skip') }), 'skip');
  const row = t.store.db.prepare("SELECT status, evidence_hash AS hash FROM checklist_run_item WHERE run_id = ? AND item_id = 'ech0217_exported'").get(runId);
  assert.equal(row.status, 'skipped');
  assert.ok(row.hash, 'the hash of the export is still there');
  setLine(t, 'own_line');
  assert.deepEqual(wouldKeep(t), { baseMinor: 25000, reductionsLine: 'own_line' });
  assert.equal(must(mark(t), 'file').reductionsLine, 'own_line');
});

test('a Vorschlag to file carries the way from the moment it is drafted, and the approval keeps that one', () => {
  for (const [drafted, later] of [WAYS, [...WAYS].reverse()]) {
    const { t } = creditedBook();
    setLine(t, drafted);
    const input = { idempotencyKey: key('draft') };
    const vorschlag = must(restMark(t, 'agent', input), 'draft');
    assert.equal(vorschlag.drafted, true);
    const payload = () => JSON.parse(t.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(vorschlag.actionId).p);
    assert.equal(payload().reductionsLine, drafted, 'what the card shows');
    setLine(t, later);
    // The same call again is the same Vorschlag, before and after the decision.
    assert.equal(must(restMark(t, 'agent', input), 'resend').actionId, vorschlag.actionId);
    must(call(t, 'approve_drafted_action', { actionId: vorschlag.actionId }), 'approve');
    assert.deepEqual(stored(t), [drafted, drafted, drafted]);
    // The decided act answers its own result, and no second Vorschlag stands beside it.
    assert.equal(must(restMark(t, 'agent', input), 'resend after').reductionsLine, drafted);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 1);
  }
});

test('a Vorschlag says nothing about it for a period without a reduction', () => {
  const t = book();
  invoice(t, '2026-07-02', [[100000, 'UST81']]);
  const { actionId } = must(restMark(t, 'agent'), 'draft');
  const { p } = t.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(actionId);
  assert.ok(!('reductionsLine' in JSON.parse(p)), p);
});

test('bookings changed since the export: the books no longer know its way, so the setting counts', () => {
  const { t } = creditedBook();
  recordExport(t);
  credit(t, '2026-09-10', invoice(t, '2026-09-02', [[40000, 'UST81']]), 10000);
  setLine(t, 'own_line');
  assert.deepEqual(wouldKeep(t), { baseMinor: 35000, reductionsLine: 'own_line' });
});

test('an unknown way is refused before anything is written, for an agent already when it proposes', () => {
  const { t } = creditedBook();
  for (const reductionsLine of ['235', '', null, 1]) {
    const r = mark(t, { reductionsLine });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, 'invalid_input');
    const rest = handleRest('vat_mark_filed', { workspaceId: t.workspaceId, period: '2026-Q3', reductionsLine, idempotencyKey: key('r') }, depsOn(t, JAN)).body;
    assert.equal(rest.ok, false, JSON.stringify(rest));
    const agent = handleRest('vat_mark_filed', { workspaceId: t.workspaceId, period: '2026-Q3', reductionsLine, idempotencyKey: key('a') }, depsOn(t, JAN, 'agent')).body;
    assert.equal(agent.ok, false, JSON.stringify(agent));
    assert.equal(agent.drafted, undefined);
  }
  assert.deepEqual(stored(t), []);
  assert.deepEqual(getAction('vat_mark_filed').inputSchema.properties.reductionsLine.enum, WAYS);
  assert.ok(!getAction('vat_mark_filed').inputSchema.required.includes('reductionsLine'));
});

test('REST takes and answers the way; an agent that states it still only proposes', () => {
  const { t } = creditedBook();
  const body = (actor, reductionsLine) =>
    handleRest('vat_mark_filed', { workspaceId: t.workspaceId, period: '2026-Q3', reductionsLine, idempotencyKey: key('rest') }, depsOn(t, JAN, actor)).body;
  const agent = body('agent', 'own_line');
  assert.equal(agent.drafted, true, JSON.stringify(agent));
  assert.deepEqual(stored(t), []);
  assert.equal(must(body('studio', 'own_line'), 'rest').reductionsLine, 'own_line');
});

test('[INVARIANT] a standing seal keeps its way: a repeated call answers what stands and writes nothing', () => {
  const { t } = creditedBook();
  const first = must(mark(t, { reductionsLine: 'own_line', idempotencyKey: 'once' }), 'file');
  const rows = () => JSON.stringify(t.store.db.prepare('SELECT * FROM period_lock ORDER BY rowid').all());
  const before = rows();
  assert.deepEqual(mark(t, { reductionsLine: 'own_line', idempotencyKey: 'once' }), first);
  // The same key for another way is a different request.
  assert.equal(mark(t, { reductionsLine: 'in_200', idempotencyKey: 'once' }).error, 'idempotency_key_conflict');
  for (const again of [{ reductionsLine: 'in_200' }, {}]) {
    assert.equal(must(mark(t, again), 'again').reductionsLine, 'own_line', JSON.stringify(again));
  }
  assert.equal(rows(), before);
  assert.equal(wouldKeep(t), null, 'a filed period has nothing left to choose');
});

test('[INVARIANT] a filing from before the column answers in_200, which is what it reads as', () => {
  const { t } = creditedBook();
  must(mark(t), 'file');
  t.store.db.prepare('UPDATE period_lock SET vat_reductions_line = NULL').run();
  assert.equal(must(mark(t, { reductionsLine: 'own_line' }), 'again').reductionsLine, 'in_200');
});

test('[INVARIANT] tenant: neither the export nor the filing of one company decides the way of another', () => {
  const { t } = creditedBook();
  const other = secondWorkspace(t);
  const o = { ...t, ...other, on: () => other.ctx };
  credit(o, '2026-07-10', invoice(o, '2026-07-02', [[100000, 'UST81']]), 25000);
  recordExport(t);
  setLine(t, 'own_line');
  // Theirs is the later export of the same period: read across companies it would hide ours.
  setLine(o, 'own_line');
  recordExport(o, '2026-10-06');
  setLine(o, 'in_200');
  const theirs = { workspaceId: other.workspaceId };
  assert.equal(wouldKeep(t).recorded, 'in_200');
  assert.equal(wouldKeep(t, theirs).recorded, 'own_line');
  assert.equal(mark(t, {}, theirs).recorded.reductionsLine, 'own_line');
  // Each company's own setting agreeing with its own export settles it for that company alone.
  setLine(t, 'in_200');
  assert.equal(must(mark(t), 'ours').reductionsLine, 'in_200');
  assert.deepEqual(stored(t, other.workspaceId), []);
  setLine(o, 'own_line');
  assert.equal(must(mark(t, {}, theirs), 'theirs').reductionsLine, 'own_line');
  assert.deepEqual([stored(t)[0], stored(t, other.workspaceId)[0]], ['in_200', 'own_line']);
});

test('one draft key in two companies: each Vorschlag carries its own company\'s way (critic F12)', () => {
  const { t } = creditedBook();
  const other = secondWorkspace(t);
  const o = { ...t, ...other, on: () => other.ctx };
  credit(o, '2026-07-10', invoice(o, '2026-07-02', [[100000, 'UST81']]), 25000);
  setLine(o, 'own_line');
  const draft = (workspaceId) => must(restMark(t, 'agent', { workspaceId, idempotencyKey: 'file235-same' }), workspaceId);
  const wayOf = (workspaceId) => JSON.parse(t.store.db.prepare("SELECT payload_json AS p FROM agent_action WHERE workspace_id = ? AND action_tool = 'vat_mark_filed'").get(workspaceId).p).reductionsLine;
  for (const ws of [t.workspaceId, other.workspaceId]) assert.equal(draft(ws).drafted, true);
  assert.deepEqual([wayOf(t.workspaceId), wayOf(other.workspaceId)], ['in_200', 'own_line']);
});

test('vat_period_checks names a way only while Ziffer 235 would show something', () => {
  const plain = book();
  const inv = invoice(plain, '2026-07-02', [[100000, 'UST81'], [20000, 'EXPORT0']]);
  assert.equal(wouldKeep(plain), null, 'no reduction');
  const exempt = book();
  credit(exempt, '2026-07-10', invoice(exempt, '2026-07-02', [[50000, 'EXPORT0']]));
  assert.equal(wouldKeep(exempt), null, 'the credit of an export stays net in 200 and 220');
  const cn = credit(plain, '2026-07-10', inv, 10000);
  assert.notEqual(wouldKeep(plain), null);
  cancel(plain, '2026-07-11', cn);
  assert.equal(wouldKeep(plain), null, 'taken back in the same period');
  const saldo = creditedBook({ method: 'saldo' }, 23000).t;
  const half = { periodStart: '2026-07-01', periodEnd: '2026-12-31' };
  assert.deepEqual(must(call(saldo, 'vat_period_checks', half), 'saldo').reductions, { baseMinor: 24863, reductionsLine: 'in_200' });
});

test('the dialog uses the words the setting has', () => {
  const words = SETTING_PRESENTATION['vat.reductions_line'];
  const both = [[deVat, 'de-CH'], [enVat, 'en']];
  for (const [messages, locale] of both) {
    const say = messages.vat.return;
    for (const way of WAYS) assert.equal(say.reductionsWay[way], words.valueLabels[way][locale]);
  }
});

test('the Umsatzabstimmung of the year shows Ziffer 235 as its own figure, and only when the returns do', () => {
  const FY = { label: '2026', periodStart: '2026-01-01', periodEnd: '2026-12-31' };
  for (const way of WAYS) {
    const { t } = creditedBook();
    for (const q of ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']) must(mark(t, { period: q, reductionsLine: way }), q);
    const v = evaluateValidation(t.on(JAN), 'umsatzabstimmung', FY);
    assert.equal(v.result, 'pass', JSON.stringify(v));
    assert.equal(v.figures.revenuePerStatementsMinor, 75000);
    assert.equal(v.figures.declaredZiffer235Minor, way === 'own_line' ? 25000 : undefined);
    assert.equal(v.figures.declaredZiffer200Minor, way === 'own_line' ? 100000 : 75000);
  }
});
