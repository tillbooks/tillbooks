/**
 * G24 K6b, critic K6B-H1: the `scheduled` `dauerbuchungen` bindings are an EXACT key set. The step sends
 * `{workspaceId, date, source, description, template, idempotencyKey}` and `template` is `{standardId, asks}`; any other
 * key `postEntry` reads (`currency`, `fxRate`, `entryId`, `ref`, `bookAgain`, `overrideReason`, `attach`, `lines`) is
 * refused `origin_not_admitted` / `input_not_bound` at the direct post, at filing and at release, and nothing is booked
 * or filed. The critic's own probes (`test/critic/config-k6b-probes.test.mjs`, K6B-H1 and K6B-H1b) cover the currency
 * and rate; this file covers every other key at all three points.
 *
 * Synthetic by construction: an invented «Miete» Vorlage in a fresh book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { scheduledOrigin, seatOrigin, withOrigin } from '../../dist/core/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { DAUERBUCHUNG_INPUT_KEYS, DAUERBUCHUNG_TEMPLATE_KEYS, setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { world, must } from '../banking/bank-inbox-support.mjs';

const RENT = 250000;
const leg = (t, number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });

/** Anna's «Miete» Vorlage (Dr 6000 / Cr 2800, asks 2'500.00) scheduled monthly from March, the clock on its due day. */
function rent(mode) {
  const t = world();
  const vorlage = must(
    setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg(t, '6000', 'debit', { kind: 'ask', label: 'Miete' }), leg(t, '2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-miete' }),
  ).standard.id;
  must(setVorlageSchedule(t.ctx, { vorlageId: vorlage, every: 'month', anchorDay: 31, start: '2026-03-01', mode, asks: { 0: RENT }, idempotencyKey: 's-miete' }));
  t.clock.now = () => '2026-03-31T08:00:00.000Z';
  const stepInput = {
    workspaceId: t.workspaceId,
    date: '2026-03-31',
    source: 'manual',
    description: 'Miete 03.2026',
    template: { standardId: vorlage, asks: { 0: RENT } },
    idempotencyKey: `schedule:${vorlage}:2026-03`,
  };
  const count = (table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(t.workspaceId).n;
  const stepCtx = (origin) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'system', origin, clock: t.clock, ids: t.ids });
  const file = (payload) =>
    withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
      enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload, dialCapability: null, idempotencyKey: stepInput.idempotencyKey }),
    );
  const directPost = (input) => withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => getAction('post_entry').run({ ...t.deps, actor: 'user_1', origin }, input));
  const owner = { ...t.deps, actor: 'user_1', origin: seatOrigin('user_1', 'rest') };
  const approve = (actionId) => getAction('approve_drafted_action').run(owner, { workspaceId: t.workspaceId, actionId });
  return { t, stepInput, count, file, directPost, approve };
}

/** Each key the step never sends, with a value `postEntry` would act on. */
const FOREIGN_KEYS = {
  currency: { currency: 'EUR', fxRate: '9.5' },
  entryId: { entryId: 'je_someone_elses_draft' },
  ref: { ref: 'R-2026-0099' },
  bookAgain: { bookAgain: true },
  overrideReason: { overrideReason: 'bypass a refusal' },
  attach: { attach: ['doc_k6b_x'] },
  lines: { lines: [] },
};

/** A template carrying a key besides the version and its asks, and inputs short of a key the step sends. */
const OTHER_SHAPES = (s) => ({
  'template key': { ...s, template: { ...s.template, lines: [] } },
  'template without asks': { ...s, template: { standardId: s.template.standardId } },
  'no source': (({ source: _s, ...rest }) => rest)(s),
  'another source': { ...s, source: 'bank' },
  'another workspace': { ...s, workspaceId: 'ws_elsewhere' },
});

const refusedNotBound = (r) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'origin_not_admitted', JSON.stringify(r));
  assert.equal(r.reason, 'input_not_bound', JSON.stringify(r));
};

test('the exact key sets are what the step sends', () => {
  assert.deepEqual([...DAUERBUCHUNG_INPUT_KEYS].sort(), ['date', 'description', 'idempotencyKey', 'source', 'template', 'workspaceId']);
  assert.deepEqual([...DAUERBUCHUNG_TEMPLATE_KEYS].sort(), ['asks', 'standardId']);
});

test('control: the exact step input posts directly at mode post, and files and releases at mode propose', () => {
  {
    const { stepInput, count, directPost } = rent('post');
    assert.equal(directPost(stepInput).ok, true);
    assert.equal(count('journal_entry'), 1);
  }
  {
    const { stepInput, count, file, approve } = rent('propose');
    const filed = file(stepInput);
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(approve(filed.actionId).ok, true);
    assert.equal(count('journal_entry'), 1);
  }
});

for (const [name, extra] of Object.entries(FOREIGN_KEYS)) {
  test(`direct post: ${name} the step never sends is refused input_not_bound, nothing posts`, () => {
    const { stepInput, count, directPost } = rent('post');
    refusedNotBound(directPost({ ...stepInput, ...extra }));
    assert.equal(count('journal_entry'), 0);
  });

  test(`filing: ${name} the step never files is refused input_not_bound, nothing is filed`, () => {
    const { stepInput, count, file } = rent('propose');
    refusedNotBound(file({ ...stepInput, ...extra }));
    assert.equal(count('agent_action'), 0);
    assert.equal(count('journal_entry'), 0);
  });

  test(`release: ${name} written into a filed Dauerbuchungen Vorschlag is refused at approval, nothing posts`, () => {
    const { t, stepInput, count, file, approve } = rent('propose');
    const filed = file(stepInput);
    assert.equal(filed.ok, true, JSON.stringify(filed));
    t.store.db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(JSON.stringify({ ...stepInput, ...extra }), filed.actionId);
    const r = approve(filed.actionId);
    assert.match(JSON.stringify(r), /origin_not_admitted/, JSON.stringify(r));
    assert.match(JSON.stringify(r), /input_not_bound/, JSON.stringify(r));
    assert.equal(count('journal_entry'), 0);
  });
}

test('every other shape off the step input is refused at all three points', () => {
  for (const name of Object.keys(OTHER_SHAPES(rent('post').stepInput))) {
    const p = rent('post');
    refusedNotBound(p.directPost(OTHER_SHAPES(p.stepInput)[name]));
    assert.equal(p.count('journal_entry'), 0, name);
    const f = rent('propose');
    refusedNotBound(f.file(OTHER_SHAPES(f.stepInput)[name]));
    assert.equal(f.count('agent_action'), 0, name);
    const filed = f.file(f.stepInput);
    assert.equal(filed.ok, true, name);
    f.t.store.db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(JSON.stringify(OTHER_SHAPES(f.stepInput)[name]), filed.actionId);
    assert.match(JSON.stringify(f.approve(filed.actionId)), /origin_not_admitted/, name);
    assert.equal(f.count('journal_entry'), 0, name);
  }
});
