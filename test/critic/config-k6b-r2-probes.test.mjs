/**
 * NON-AUTHOR CODE CRITIC PROBES, G24 slice K6b, ROUND 2 (after the fix round d854cc9da..c1c76373c). Each probe that
 * fails on the branch was a finding; the fix round (21.12.2026) closed K6B-R2-M1 and K6B-R2-L1. A probe that passes
 * stays as a regression test.
 *
 * Synthetic by construction: an invented «Miete» Vorlage and the N04 world's invented counterparty, in fresh books.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction, ACTIONS } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { scheduledOrigin, seatOrigin, withOrigin } from '../../dist/core/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { autobookKey, grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { assertClaimInvariantHolds, world, must } from '../banking/bank-inbox-support.mjs';
import { at, bookAsProposed, debits, entryCount, proposalOf, ruleWorld } from '../banking/n04-autobook-support.mjs';
import { postingDoorCensus } from '../ledger/posting-door-census.mjs';

const RENT = 250000;
const leg = (t, number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });

/** Anna's «Miete» (Dr 6000 / Cr 2800, asks 2'500.00) monthly from March, a second Vorlage «Leasing», the clock on 31.03. */
function rent(mode) {
  const t = world();
  const vorlage = must(
    setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg(t, '6000', 'debit', { kind: 'ask', label: 'Miete' }), leg(t, '2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-miete' }),
  ).standard.id;
  const leasing = must(
    setBankStandard(t.ctx, { scope: 'manual', label: 'Leasing', legs: [leg(t, '6100', 'debit', { kind: 'ask', label: 'Leasing' }), leg(t, '2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-leasing' }),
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
  const lines = () =>
    t.store.db
      .prepare(
        `SELECT e.date AS dt, e.description AS ds, a.number AS n, l.base_debit_minor AS bd, l.base_credit_minor AS bc, l.currency AS cur
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? ORDER BY l.rowid`,
      )
      .all(t.workspaceId);
  const stepCtx = (origin) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'system', origin, clock: t.clock, ids: t.ids });
  const file = (payload) =>
    withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
      enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload, dialCapability: null, idempotencyKey: stepInput.idempotencyKey }),
    );
  const directPost = (input) => withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => getAction('post_entry').run({ ...t.deps, actor: 'user_1', origin }, input));
  const owner = { ...t.deps, actor: 'user_1', origin: seatOrigin('user_1', 'rest') };
  const approve = (actionId) => getAction('approve_drafted_action').run(owner, { workspaceId: t.workspaceId, actionId });
  /** File the exact step input, then write `payload` over the stored row (the payload write the mint census watches). */
  const fileThenWrite = (payload) => {
    const filed = file(stepInput);
    assert.equal(filed.ok, true, JSON.stringify(filed));
    t.store.db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(typeof payload === 'string' ? payload : JSON.stringify(payload), filed.actionId);
    return filed.actionId;
  };
  return { t, vorlage, leasing, stepInput, count, lines, file, directPost, approve, fileThenWrite };
}

/** Every shape off the step input that (a) of the focus names: each must be refused at all three points. */
function offShapes(s, leasing) {
  const json = (text) => JSON.parse(text);
  const asJson = JSON.stringify(s);
  return {
    'a JSON __proto__ key carrying a currency': json(asJson.replace(/^\{/, '{"__proto__":{"currency":"EUR","fxRate":"9.5"},')),
    'a constructor key': { ...s, constructor: { currency: 'EUR' } },
    'a JSON __proto__ key inside template': { ...s, template: json(JSON.stringify(s.template).replace(/^\{/, '{"__proto__":{"lines":[]},')) },
    'a JSON __proto__ key inside asks': { ...s, template: { ...s.template, asks: json(JSON.stringify(s.template.asks).replace(/^\{/, '{"__proto__":{"0":1},')) } },
    'an extra ask (a second amount)': { ...s, template: { ...s.template, asks: { ...s.template.asks, 1: 100 } } },
    'the amount as a string': { ...s, template: { ...s.template, asks: { 0: String(RENT) } } },
    'the amount one centime more': { ...s, template: { ...s.template, asks: { 0: RENT + 1 } } },
    'asks as an array': { ...s, template: { ...s.template, asks: [RENT] } },
    'asks null': { ...s, template: { ...s.template, asks: null } },
    'no asks key, asks moved up': { ...s, template: { standardId: s.template.standardId }, asks: s.template.asks },
    'another Vorlage under the rent key': { ...s, template: { ...s.template, standardId: leasing } },
    'the version as a number': { ...s, template: { ...s.template, standardId: 7 } },
    'a key of another period, the due date of this one': { ...s, idempotencyKey: s.idempotencyKey.replace('2026-03', '2026-02') },
    'the key of another series': { ...s, idempotencyKey: `schedule:${leasing}:2026-03` },
    'a key without a period': { ...s, idempotencyKey: `schedule:${s.template.standardId}` },
    'the key as a number': { ...s, idempotencyKey: 202603 },
    'a date of another period': { ...s, date: '2026-04-30' },
    'a date that is no date': { ...s, date: '2026-03-32' },
    'the date as a timestamp': { ...s, date: '2026-03-31T00:00:00.000Z' },
    'no workspaceId': (({ workspaceId: _w, ...rest }) => rest)(s),
    'no description': (({ description: _d, ...rest }) => rest)(s),
    'the description as a number': { ...s, description: 42 },
  };
}

const refused = (r, what) => {
  assert.equal(r.ok, false, `${what}: ${JSON.stringify(r)}`);
  assert.match(JSON.stringify(r), /origin_not_admitted|invalid_input/, `${what}: ${JSON.stringify(r)}`);
};

test('K6B-R2-P1 (a) direct post: every key and value shape off the step input is refused, nothing posts', () => {
  const names = Object.keys(offShapes(rent('post').stepInput, 'x'));
  for (const name of names) {
    const p = rent('post');
    const r = p.directPost(offShapes(p.stepInput, p.leasing)[name]);
    refused(r, name);
    assert.equal(r.error, 'origin_not_admitted', `${name}: the gate, not the verb, refuses: ${JSON.stringify(r)}`);
    assert.equal(p.count('journal_entry'), 0, name);
  }
  // At the direct post the date must be the due date itself, not another day of its period (round 12 LOW-2).
  const p = rent('post');
  refused(p.directPost({ ...p.stepInput, date: '2026-03-30' }), 'another day of the period');
  assert.equal(p.count('journal_entry'), 0);
  // And the description is the step's own.
  refused(p.directPost({ ...p.stepInput, description: 'Miete 03.2026 (Nachtrag)' }), 'another description');
  assert.equal(p.count('journal_entry'), 0);
});

test('K6B-R2-P2 (a) filing: every key and value shape off the step input is refused, nothing is filed', () => {
  const names = Object.keys(offShapes(rent('propose').stepInput, 'x'));
  for (const name of [...names, 'another day of the period', 'another description']) {
    const p = rent('propose');
    const payload =
      name === 'another day of the period'
        ? { ...p.stepInput, date: '2026-03-30' }
        : name === 'another description'
          ? { ...p.stepInput, description: 'Miete 03.2026 (Nachtrag)' }
          : offShapes(p.stepInput, p.leasing)[name];
    const r = p.file(payload);
    refused(r, name);
    assert.equal(p.count('agent_action'), 0, name);
  }
});

test('K6B-R2-P3 (a) release: every key and value shape written into a filed Vorschlag is refused at approval, nothing posts', () => {
  const names = Object.keys(offShapes(rent('propose').stepInput, 'x'));
  for (const name of names) {
    const p = rent('propose');
    // An own `__proto__` key (from JSON.parse) serialises as a plain key, as a stored payload would carry it.
    const actionId = p.fileThenWrite(JSON.stringify(offShapes(p.stepInput, p.leasing)[name]));
    const r = p.approve(actionId);
    assert.equal(r.ok, false, `${name}: ${JSON.stringify(r)}`);
    assert.equal(p.count('journal_entry'), 0, `${name}: ${JSON.stringify(p.lines())}`);
  }
});

test('K6B-R2-P4 (a) release stays as wide as the spec says (R44) and no wider: another day of the period and a rewritten text post, at the schedule amount and accounts', () => {
  // The only writer of a pending payload today is the C00 erasure sweep, which replaces an erased string with
  // `[anonymisiert]` as a whole token, never in an id-shaped value. What it can change is the text; the amount, the
  // accounts and the period are re-checked against the schedule rows.
  const p = rent('propose');
  const actionId = p.fileThenWrite({ ...p.stepInput, description: 'Miete [anonymisiert] 03.2026' });
  assert.equal(p.approve(actionId).ok, true);
  assert.deepEqual(
    p.lines().map((l) => [l.dt, l.ds, l.n, l.bd, l.bc, l.cur]),
    [
      ['2026-03-31', 'Miete [anonymisiert] 03.2026', '6000', RENT, 0, 'CHF'],
      ['2026-03-31', 'Miete [anonymisiert] 03.2026', '2800', 0, RENT, 'CHF'],
    ],
  );
  const q = rent('propose');
  assert.equal(q.approve(q.fileThenWrite({ ...q.stepInput, date: '2026-03-01' })).ok, true, 'a day of the key period other than the due date is admitted at release (spec R44: the period of date)');
  assert.deepEqual(q.lines().map((l) => [l.dt, l.n, l.bd, l.bc]), [['2026-03-01', '6000', RENT, 0], ['2026-03-01', '2800', 0, RENT]]);
});

test('K6B-R2-P5 (a) an in-process input whose prototype carries currency, rate and re-book keys posts exactly the step input (the verb reads own keys only)', () => {
  const p = rent('post');
  const input = Object.assign(Object.create({ currency: 'EUR', fxRate: '9.5', bookAgain: true, overrideReason: 'x', ref: 'R-1' }), p.stepInput);
  const r = p.directPost(input);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(p.lines().map((l) => [l.n, l.bd, l.bc, l.cur]), [['6000', RENT, 0, 'CHF'], ['2800', 0, RENT, 'CHF']]);
});

test('K6B-R2-M1d inherited attach and entryId, which the exact-key check never sees, never reach the verb', () => {
  // On the branch the gate admits both and the verb then reads them: `withAttach` validates the inherited `attach`
  // (invalid_input, field attach), `prepareTemplatePost` composes over the inherited `entryId` (not_found). A key the
  // step never sends reached the verb. Passing: the gate judges, and forwards, own plain data only.
  const a = rent('post');
  const r1 = a.directPost(Object.assign(Object.create({ attach: ['f_not_an_object'] }), a.stepInput));
  const b = rent('post');
  const r2 = b.directPost(Object.assign(Object.create({ entryId: 'je_someone_elses_draft' }), b.stepInput));
  // Fix round: the gate hands on a copy of own data, so both post the step input and nothing else. (The probe asked for
  // no `entryId` at all in the answer; a post answers its own new entry id, so what is asserted is that the inherited
  // draft id is not in the answer and that the entries are exactly the step's.)
  assert.deepEqual([r1.ok, r2.ok, r1.field ?? null], [true, true, null], `the verb read inherited keys the gate admitted: ${JSON.stringify([r1, r2])}`);
  assert.ok(!JSON.stringify(r2).includes('je_someone_elses_draft'), JSON.stringify(r2));
  for (const p of [a, b]) {
    assert.deepEqual(p.lines().map((l) => [l.dt, l.ds, l.n, l.bd, l.bc, l.cur]), [
      ['2026-03-31', 'Miete 03.2026', '6000', RENT, 0, 'CHF'],
      ['2026-03-31', 'Miete 03.2026', '2800', 0, RENT, 'CHF'],
    ]);
  }
});

test('K6B-R2-M1 the Dauerbuchungen direct-post binding judges the amount the verb posts (an input read twice: a getter on the ask)', () => {
  const p = rent('post');
  let reads = 0;
  const asks = {};
  // 2'500.00 to the gate's one read, 99'999.99 to every read after it.
  Object.defineProperty(asks, '0', { enumerable: true, get: () => (reads++ < 1 ? RENT : 9999999) });
  const r = p.directPost({ ...p.stepInput, template: { standardId: p.stepInput.template.standardId, asks } });
  const posted = p.lines().map((l) => [l.n, l.bd, l.bc]);
  assert.ok(r.ok === false || JSON.stringify(posted) === JSON.stringify([['6000', RENT, 0], ['2800', 0, RENT]]), `admitted on 2'500.00, posted ${JSON.stringify(posted)}`);
});

test('K6B-R2-M1b the Dauerbuchungen direct-post binding judges the date the verb posts (a getter on the date)', () => {
  const p = rent('post');
  let reads = 0;
  const input = { ...p.stepInput };
  Object.defineProperty(input, 'date', { enumerable: true, get: () => (reads++ < 3 ? '2026-03-31' : '2026-03-01') });
  const r = p.directPost(input);
  const dates = [...new Set(p.lines().map((l) => l.dt))];
  assert.ok(r.ok === false || JSON.stringify(dates) === JSON.stringify(['2026-03-31']), `admitted on 31.03, posted on ${JSON.stringify(dates)}`);
});

test('K6B-R2-M1 fix (filing): a Vorschlag stores the very values the gate judged, and an input that cannot be copied is refused', () => {
  const p = rent('propose');
  let reads = 0;
  const asks = {};
  Object.defineProperty(asks, '0', { enumerable: true, get: () => (reads++ < 1 ? RENT : 9999999) });
  const filed = p.file({ ...p.stepInput, template: { standardId: p.stepInput.template.standardId, asks } });
  assert.equal(filed.ok, true, JSON.stringify(filed));
  const stored = JSON.parse(p.t.store.db.prepare('SELECT payload_json FROM agent_action WHERE id = ?').get(filed.actionId).payload_json);
  assert.deepEqual(stored, p.stepInput, 'what is stored is what was judged');
  assert.equal(p.approve(filed.actionId).ok, true);
  assert.deepEqual(p.lines().map((l) => [l.n, l.bd, l.bc]), [['6000', RENT, 0], ['2800', 0, RENT]]);

  const q = rent('propose');
  const refusedProxy = q.file(new Proxy(q.stepInput, {}));
  assert.equal(refusedProxy.ok, false, JSON.stringify(refusedProxy));
  assert.equal(q.count('agent_action'), 0);
  const d = rent('post');
  const direct = d.directPost(new Proxy(d.stepInput, {}));
  assert.deepEqual([direct.error, direct.reason], ['origin_not_admitted', 'input_not_plain']);
  assert.equal(d.count('journal_entry'), 0);
});

afterEach(assertClaimInvariantHolds);

/** A world whose rule (Fernmeldewerk -> 6570) earned its grant from three clean uses by a person, granted. */
function granted() {
  const t = ruleWorld();
  for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
  const g = must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'grant-1' }), 'grant').grant;
  at(t, '2026-07-20T08:00:00.000Z');
  return { ...t, grantId: g.grantId };
}
const asAutobook = (t, input) => withOrigin(scheduledOrigin('autobook'), (origin) => getAction('book_bank_line').run({ ...t.deps, actor: 'user_1', origin }, input));
const accountsOf = (t, line) =>
  t.store.db
    .prepare(
      `SELECT a.number AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.id = (SELECT entry_id FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ? ORDER BY rowid DESC LIMIT 1)`,
    )
    .all(t.workspaceId, t.workspaceId, line)
    .map((r) => r.n)
    .sort();

test('K6B-R2-P6 (b) autobook: a JSON __proto__ key, a constructor key and a target with an extra nested key are refused', () => {
  const t = granted();
  const [line] = debits(t, [1250]);
  const target = proposalOf(t, line).target;
  const key = autobookKey(t.grantId, line);
  const base = { workspaceId: t.workspaceId, bankTxnId: line, target, idempotencyKey: key };
  const before = entryCount(t);
  for (const [name, input] of Object.entries({
    '__proto__': JSON.parse(JSON.stringify(base).replace(/^\{/, '{"__proto__":{"text":"x"},')),
    constructor: { ...base, constructor: 1 },
    'nested target key': { ...base, target: { ...target, extra: 1 } },
    'target as a string': { ...base, target: JSON.stringify(target) },
  })) {
    const r = asAutobook(t, input);
    assert.equal(r.error, 'origin_not_admitted', `${name}: ${JSON.stringify(r)}`);
  }
  assert.equal(entryCount(t), before);
  assert.equal(asAutobook(t, base).ok, true, 'control: the step input books');
});

test('K6B-R2-M1c the autobook binding judges the target the verb books (a target read twice)', () => {
  const t = granted();
  const [line] = debits(t, [1250]);
  const target = proposalOf(t, line).target;
  const foreign = JSON.parse(JSON.stringify(target).split(t.acc('6570')).join(t.acc('6500')));
  let reads = 0;
  const shifting = new Proxy(target, {
    get(o, k) {
      // The gate's canonical form reads each key once; every read after the gate sees the other account.
      reads += 1;
      return reads <= Object.keys(target).length * 2 ? o[k] : foreign[k];
    },
  });
  const r = asAutobook(t, { workspaceId: t.workspaceId, bankTxnId: line, target: shifting, idempotencyKey: autobookKey(t.grantId, line) });
  const booked = accountsOf(t, line);
  assert.ok(r.ok === false || !booked.includes('6500'), `admitted on the rule's 6570, booked ${JSON.stringify(booked)}`);
});

// --- (d) the caller census after M1, M2 and L7 ------------------------------------------------------------------
const VERBS = ACTIONS.map((a) => a.name);
const PROBE = 'src/core/zz-k6b-r2-probe/probe.ts';
const seenIn = (census) => [...census.rows.map((r) => r.key), ...census.values, ...census.doorCalls.map((r) => r.key)].filter((k) => k.startsWith(`${PROBE}|`));
const HEAD = ["import type { WorkspaceContext } from '../context.js';"];

test('K6B-R2-P7 (d) control: the census sees a module object handed to Reflect.get, a computed key from a const, and a re-export', () => {
  const census = postingDoorCensus(VERBS, {
    // An overlay file must sit in a directory that exists, or the resolver never looks for it (probe checked).
    'src/core/ledger/zz-k6b-r2-reexport.ts': "export * from './postEntry.js';",
    [PROBE]: [
      ...HEAD,
      "import * as L from '../ledger/postEntry.js';",
      "import * as R from '../ledger/zz-k6b-r2-reexport.js';",
      "export function viaReflect(ctx: WorkspaceContext): unknown { return (Reflect.get(L, 'postEntry') as (c: WorkspaceContext, i: never) => unknown)(ctx, {} as never); }",
      "const K = 'postEntry' as const;",
      'export function viaConstKey(ctx: WorkspaceContext): unknown { return L[K](ctx, {} as never); }',
      'export function viaReexport(ctx: WorkspaceContext): unknown { return R.postEntry(ctx, {} as never); }',
      'export function viaBind(ctx: WorkspaceContext): unknown { return L.postEntry.bind(null)(ctx, {} as never); }',
    ].join('\n'),
  });
  const seen = seenIn(census);
  for (const d of ['viaReflect', 'viaConstKey', 'viaReexport', 'viaBind']) assert.ok(seen.some((k) => k.startsWith(`${PROBE}|${d}|`)), `${d} unseen: ${JSON.stringify(seen)}`);
});

test('K6B-R2-L1 (d) the census sees a primitive file reached by an import() whose specifier is not a literal', () => {
  const census = postingDoorCensus(VERBS, {
    [PROBE]: [
      ...HEAD,
      "const SPEC = '../ledger/' + 'postEntry.js';",
      'export async function viaComputedImport(ctx: WorkspaceContext): Promise<unknown> { const m = await import(SPEC); return m.postEntry(ctx, {}); }',
      // Control: the same call through a literal specifier is seen, so the probe file itself resolves.
      "export async function viaLiteralImport(ctx: WorkspaceContext): Promise<unknown> { const m = await import('../ledger/postEntry.js'); return m.postEntry(ctx, {} as never); }",
    ].join('\n'),
  });
  const seen = seenIn(census);
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaLiteralImport|`)), `control unseen: ${JSON.stringify(seen)}`);
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaComputedImport|`)), `an import() of a computed specifier reaches postEntry unseen: ${JSON.stringify(seen)}`);
});
