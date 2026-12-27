/**
 * NON-AUTHOR CODE CRITIC PROBES, G24 slice K6b (the one door, the origin gate, the Dauerbuchungen and autobook
 * bindings, the caller census). Each probe that fails on the branch is a finding and is marked `{ todo: '<id>' }`;
 * the fixer un-todos it. A probe that passes stays as a regression test.
 *
 * Synthetic by construction: invented accounts, amounts and names in fresh books.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { scheduledOrigin, withOrigin } from '../../dist/core/origin.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { world, must } from '../banking/bank-inbox-support.mjs';

const RENT = 250000;
const leg = (t, number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });

/** Anna's «Miete» Vorlage (Dr 6000 / Cr 2800, 2'500.00 asked) at mode `post` from March, the clock on its due day. */
function rentAtPost(mode = 'post') {
  const t = world();
  const vorlage = must(setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg(t, '6000', 'debit', { kind: 'ask', label: 'Miete' }), leg(t, '2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-miete' })).standard.id;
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
  const lines = () =>
    t.store.db
      .prepare(
        `SELECT a.number AS n, l.debit_minor AS d, l.credit_minor AS c, l.base_debit_minor AS bd, l.base_credit_minor AS bc, l.currency AS cur
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? ORDER BY l.rowid`,
      )
      .all(t.workspaceId);
  return { t, vorlage, stepInput, lines };
}

const viaDauerbuchungenPort = (t, input) =>
  withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => getAction('post_entry').run({ ...t.deps, actor: 'user_1', origin }, input));

test('K6B-P1 control: the Dauerbuchungen origin posts exactly the step input (Dr 6000 / Cr 2800 2500.00 CHF)', () => {
  const { t, stepInput, lines } = rentAtPost();
  const r = viaDauerbuchungenPort(t, stepInput);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lines().map((l) => [l.n, l.bd, l.bc, l.cur]), [['6000', RENT, 0, 'CHF'], ['2800', 0, RENT, 'CHF']]);
});

test('K6B-H1 the Dauerbuchungen direct-post binding refuses a currency and rate the step never sends (amounts from schedule rows only, R44)', () => {
  const { t, stepInput, lines } = rentAtPost();
  const r = viaDauerbuchungenPort(t, { ...stepInput, currency: 'EUR', fxRate: '9.5' });
  const posted = lines();
  assert.equal(r.ok, false, `admitted and posted: ${JSON.stringify(posted)}`);
  assert.equal(r.error, 'origin_not_admitted');
  assert.deepEqual(posted, []);
});

// --- The Dauerbuchungen filing and release bindings, with a production approval ------------------------------
import { makeContext } from '../../dist/core/context.js';
import { seatOrigin } from '../../dist/core/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';

/** The same rent at mode `propose`: the step files a Vorschlag for March as `system`. */
function rentAtPropose() {
  const w = rentAtPost('propose');
  const { t } = w;
  const stepCtx = (origin) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'system', origin, clock: t.clock, ids: t.ids });
  const owner = { ...t.deps, actor: 'user_1', origin: seatOrigin('user_1', 'rest') };
  const approve = (actionId) => getAction('approve_drafted_action').run(owner, { workspaceId: t.workspaceId, actionId });
  return { ...w, stepCtx, approve };
}

test('K6B-P2 control: a filing exactly as proposeRun files it is admitted and releases as today', () => {
  const { t, stepInput, lines, stepCtx, approve } = rentAtPropose();
  const filed = withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
    enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload: stepInput, dialCapability: null, idempotencyKey: stepInput.idempotencyKey }),
  );
  assert.equal(filed.ok, true, JSON.stringify(filed));
  const r = approve(filed.actionId);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lines().map((l) => [l.n, l.bd, l.bc, l.cur]), [['6000', RENT, 0, 'CHF'], ['2800', 0, RENT, 'CHF']]);
  void t;
});

test('K6B-H1b the Dauerbuchungen filing binding refuses a currency and rate the step never files, and the release would post them', () => {
  const { stepInput, lines, stepCtx, approve } = rentAtPropose();
  const payload = { ...stepInput, currency: 'EUR', fxRate: '9.5' };
  const filed = withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
    enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload, dialCapability: null, idempotencyKey: stepInput.idempotencyKey }),
  );
  let posted = [];
  if (filed.ok) {
    approve(filed.actionId);
    posted = lines();
  }
  assert.equal(filed.ok, false, `filed and, approved, posted: ${JSON.stringify(posted)}`);
  assert.equal(filed.error, 'origin_not_admitted');
});

// --- The caller census: does it bite on every way to reach a primitive? ------------------------------------------
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ACTIONS } from '../../dist/api/registry.js';
import { postingDoorCensus } from '../ledger/posting-door-census.mjs';

const VERBS = ACTIONS.map((a) => a.name);
const PROBE = 'src/core/zz-k6b-critic-probe/probe.ts';
/** Every census finding (rows, values, door calls) that names the probe file. */
const seenIn = (census, file = PROBE) => [...census.rows.map((r) => r.key), ...census.values, ...census.doorCalls.map((r) => r.key)].filter((k) => k.startsWith(`${file}|`));
const HEAD = ["import type { WorkspaceContext } from '../context.js';"];

test('K6B-P3 control: the census sees a namespace import called by property, a destructured alias and a .call', () => {
  const census = postingDoorCensus(VERBS, {
    [PROBE]: [
      ...HEAD,
      "import * as L from '../ledger/postEntry.js';",
      'export function viaNamespace(ctx: WorkspaceContext): unknown { return L.postEntry(ctx, {} as never); }',
      'export function viaDestructure(ctx: WorkspaceContext): unknown { const { postEntry: p } = L; return p(ctx, {} as never); }',
      'export function viaCall(ctx: WorkspaceContext): unknown { return L.postEntry.call(null, ctx, {} as never); }',
    ].join('\n'),
  });
  const seen = seenIn(census);
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaNamespace|`)), JSON.stringify(seen));
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaDestructure|`)), JSON.stringify(seen));
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaCall|`)), JSON.stringify(seen));
});

test('K6B-M1 the census sees a primitive reached through a namespace by element access', () => {
  const census = postingDoorCensus(VERBS, {
    [PROBE]: [
      ...HEAD,
      "import * as L from '../ledger/postEntry.js';",
      "export function viaElement(ctx: WorkspaceContext): unknown { return L['postEntry'](ctx, {} as never); }",
      "export async function viaDynamic(ctx: WorkspaceContext): Promise<unknown> { const m = await import('../ledger/postEntry.js'); return m['postEntry'](ctx, {} as never); }",
    ].join('\n'),
  });
  const seen = seenIn(census);
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaElement|`)), `element access unseen: ${JSON.stringify(seen)}`);
  assert.ok(seen.some((k) => k.startsWith(`${PROBE}|viaDynamic|`)), `dynamic import unseen: ${JSON.stringify(seen)}`);
});

test('K6B-M2 the census sees a primitive call in door.ts outside the hand-over, and the callers of what it exports', () => {
  const DOOR = 'src/core/ledger/postingRules/door.ts';
  const door = readFileSync(fileURLToPath(new URL(`../../${DOOR}`, import.meta.url)), 'utf8');
  const census = postingDoorCensus(VERBS, {
    [DOOR]: `${door}\n/** A second way out of the door, past the hand-over and past POSTING_EVENTS. */\nexport function postAside(ctx: WorkspaceContext, input: PostEntryInput): Result<PostEntryOk> {\n  return postEntry(ctx, input);\n}\n`,
    [PROBE]: [...HEAD, "import { postAside } from '../ledger/postingRules/door.js';", 'export function aside(ctx: WorkspaceContext): unknown { return postAside(ctx, {} as never); }'].join('\n'),
  });
  const inDoor = [...census.rows.map((r) => r.key), ...census.values].filter((k) => k.startsWith(`${DOOR}|postAside|`));
  const seen = seenIn(census);
  assert.ok(inDoor.length > 0 || seen.length > 0, 'a primitive call in door.ts outside handOver, and its caller, are both invisible to the census');
});

// --- The origin gate across routes, the seam, and an origin-less caller -------------------------------------------
import { fixture } from '../api/conformance-contract.mjs';
import { callTool } from '../../dist/api/mcp.js';
import { hostOrigin } from '../../dist/core/origin.js';

const toolAnswer = (r) => JSON.parse(r.content[0].text);

function retainerWorld() {
  const fx = fixture();
  const lines = [
    { account: fx.accId('1020'), debit: 50000 },
    { account: fx.accId('3400'), credit: 50000 },
  ];
  const input = (key) => ({ workspaceId: fx.workspaceId, date: '2026-07-01', source: 'manual', description: 'Retainer Juli', idempotencyKey: key, lines });
  const count = (table) => fx.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(fx.workspaceId).n;
  const owner = { ...fx.deps, actor: 'studio', origin: seatOrigin('studio', 'rest') };
  return { fx, input, count, owner };
}

test('K6B-P4 control: an agent batch at ask files each item as its own post_entry Vorschlag, and each releases as today', () => {
  const { fx, input, count, owner } = retainerWorld();
  assert.equal(getAction('set_agent_dial').run(owner, { workspaceId: fx.workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'dial' }).ok, true);
  const agent = { ...fx.deps, actor: 'agent', origin: seatOrigin('agent', 'mcp') };
  const batch = toolAnswer(callTool(agent, 'post_entries', { workspaceId: fx.workspaceId, items: [input('b-1'), input('b-2')] }));
  assert.equal(batch.ok, true, JSON.stringify(batch));
  const ids = fx.deps.store.db.prepare("SELECT id, action_tool, filing_origin_json FROM agent_action WHERE workspace_id = ? AND status = 'pending'").all(fx.workspaceId);
  assert.equal(ids.length, 2, JSON.stringify(ids));
  for (const row of ids) {
    assert.equal(row.action_tool, 'post_entry');
    assert.deepEqual(JSON.parse(row.filing_origin_json), { kind: 'seat', actor: 'agent', via: 'mcp' });
  }
  const before = count('journal_entry');
  for (const row of ids) assert.equal(getAction('approve_drafted_action').run(owner, { workspaceId: fx.workspaceId, actionId: row.id }).ok, true);
  assert.equal(count('journal_entry'), before + 2);
});

test('K6B-P5 a call the seam refuses by origin writes nothing at all: no Vorschlag and no agent trace row', () => {
  const { fx, input, count, owner } = retainerWorld();
  assert.equal(getAction('set_agent_dial').run(owner, { workspaceId: fx.workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'dial' }).ok, true);
  const before = { action: count('agent_action'), call: count('agent_call'), journal: count('journal_entry') };
  const r = toolAnswer(callTool({ ...fx.deps, actor: 'agent', origin: hostOrigin() }, 'post_entry', input('seam-host')));
  assert.equal(r.error, 'origin_not_admitted', JSON.stringify(r));
  assert.deepEqual({ action: count('agent_action'), call: count('agent_call'), journal: count('journal_entry') }, before);
});

test('K6B-P6 an engine filer that minted nothing (the scheduler host context) cannot file a gated verb: book_bank_line or post_entry', () => {
  const { fx, input, count } = retainerWorld();
  const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'system', clock: fx.deps.clock, ids: fx.deps.ids });
  const before = count('agent_action');
  const p = enqueueDraftedAction(ctx, { actionTool: 'post_entry', payload: input('host-file'), dialCapability: null, idempotencyKey: 'host-file' });
  assert.equal(p.error, 'origin_not_admitted', JSON.stringify(p));
  const b = enqueueDraftedAction(ctx, { actionTool: 'book_bank_line', payload: { workspaceId: fx.workspaceId, bankTxnId: 'btx_x', target: { kind: 'accounts' }, idempotencyKey: 'host-bbl' }, dialCapability: null, idempotencyKey: 'host-bbl' });
  assert.equal(b.error, 'origin_not_admitted', JSON.stringify(b));
  assert.equal(count('agent_action'), before);
});

test('K6B-L1 a deps object with no origin and no embedder mark is the host, not a seat (spec: only ApiDeps.embedder mints the embedder seat)', { todo: 'K6B-L1' }, () => {
  const { fx, input, count } = retainerWorld();
  const { embedder: _e, origin: _o, ...bare } = fx.deps;
  const before = count('journal_entry');
  const r = getAction('post_entry').run({ ...bare, actor: 'studio' }, input('bare'));
  assert.equal(r.ok, false, `an origin-less, non-embedder deps posted: ${JSON.stringify(r).slice(0, 120)}`);
  assert.equal(count('journal_entry'), before);
});

test('K6B-P7 a release refuses a well-formed recorded filing origin whose kind the verb does not admit (an edited row, kind rule on set_bank_opening_balance)', () => {
  const { fx, count, owner } = retainerWorld();
  const agentCtx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'agent', origin: seatOrigin('agent', 'mcp'), clock: fx.deps.clock, ids: fx.deps.ids });
  const payload = { workspaceId: fx.workspaceId, bankAccountId: 'bka_none', amountMinor: 100000, date: '2026-01-01', idempotencyKey: 'sbo-1' };
  const filed = enqueueDraftedAction(agentCtx, { actionTool: 'set_bank_opening_balance', payload, dialCapability: null, idempotencyKey: 'sbo-1' });
  assert.equal(filed.ok, true, JSON.stringify(filed));
  fx.deps.store.db.prepare('UPDATE agent_action SET filing_origin_json = ? WHERE id = ?').run(JSON.stringify({ kind: 'rule', ruleId: 'rule_x', firing: 'event' }), filed.actionId);
  const before = count('journal_entry');
  const r = getAction('approve_drafted_action').run(owner, { workspaceId: fx.workspaceId, actionId: filed.actionId });
  assert.match(JSON.stringify(r), /origin_not_admitted/, JSON.stringify(r));
  assert.match(JSON.stringify(r), /filing_origin_not_admitted/, JSON.stringify(r));
  assert.equal(count('journal_entry'), before);
});

// --- The binding conditions no builder suite exercised (mutants MK, MN, ML, MM, ME, MF survived without these) ----
import { clearVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { ruleOrigin, releaseOrigin } from '../../dist/core/origin.js';
import { defineRule, postTemplate, workspace as automationWorkspace } from '../automation/support.mjs';

const refusedWith = (r, reason) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'origin_not_admitted', JSON.stringify(r));
  assert.equal(r.reason, reason, JSON.stringify(r));
};

test('K6B-P8 direct post (R44): the setter only, the current period only, an active schedule only; each refused not_a_due_post and nothing posts', () => {
  // (a) another person than the schedule's setter.
  {
    const { t, stepInput, lines } = rentAtPost();
    const r = withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => getAction('post_entry').run({ ...t.deps, actor: 'user_2', origin }, stepInput));
    refusedWith(r, 'not_a_due_post');
    assert.deepEqual(lines(), []);
  }
  // (b) a catch-up: on 30.04.2026 the March occurrence is no longer the current period.
  {
    const { t, stepInput, lines } = rentAtPost();
    t.clock.now = () => '2026-04-30T08:00:00.000Z';
    refusedWith(viaDauerbuchungenPort(t, stepInput), 'not_a_due_post');
    assert.deepEqual(lines(), []);
  }
  // (c) the schedule was cleared (Anna's S1 of round 11 (i)): no active schedule, nothing posts.
  {
    const { t, stepInput, lines } = rentAtPost();
    const sid = t.store.db.prepare("SELECT id FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active'").get(t.workspaceId).id;
    must(clearVorlageSchedule(t.ctx, { scheduleId: sid, idempotencyKey: 'clr' }));
    refusedWith(viaDauerbuchungenPort(t, stepInput), 'not_a_due_post');
    assert.deepEqual(lines(), []);
  }
  // (d) mode propose: the step files, it never posts directly.
  {
    const { t, stepInput, lines } = rentAtPost('propose');
    refusedWith(viaDauerbuchungenPort(t, stepInput), 'not_a_due_post');
    assert.deepEqual(lines(), []);
  }
  // (e) another amount than the active schedule's asks.
  {
    const { t, stepInput, lines } = rentAtPost();
    refusedWith(viaDauerbuchungenPort(t, { ...stepInput, template: { ...stepInput.template, asks: { 0: RENT + 100 } } }), 'not_a_due_post');
    assert.deepEqual(lines(), []);
  }
});

test('K6B-P9 filing (R46): a future period and a foreign amount are refused at filing; nothing is filed', () => {
  const { t, vorlage, stepInput, stepCtx } = rentAtPropose();
  const file = (payload) =>
    withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload, dialCapability: null, idempotencyKey: payload.idempotencyKey }));
  const rows = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(t.workspaceId).n;
  const before = rows();
  refusedWith(file({ ...stepInput, date: '2026-04-30', description: 'Miete 04.2026', idempotencyKey: `schedule:${vorlage}:2026-04` }), 'input_not_bound');
  refusedWith(file({ ...stepInput, template: { ...stepInput.template, asks: { 0: 1 } } }), 'input_not_bound');
  assert.equal(rows(), before);
});

test('K6B-P10 release (R44): a Dauerbuchungen Vorschlag whose stored asks match no schedule row is refused at release', () => {
  const { t, stepInput, lines, stepCtx, approve } = rentAtPropose();
  const filed = withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
    enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload: stepInput, dialCapability: null, idempotencyKey: stepInput.idempotencyKey }),
  );
  assert.equal(filed.ok, true, JSON.stringify(filed));
  // The row edited after filing (the payload write the mint census watches): 99'999.99 instead of 2'500.00.
  const edited = { ...stepInput, template: { ...stepInput.template, asks: { 0: 9999999 } } };
  t.store.db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(JSON.stringify(edited), filed.actionId);
  const r = approve(filed.actionId);
  assert.match(JSON.stringify(r), /origin_not_admitted/, JSON.stringify(r));
  assert.deepEqual(lines(), []);
});

test("K6B-P11 rule (R33): a rule origin posts only as the rule's author, and only for the rule's own verb", () => {
  const { deps, workspaceId, accId } = automationWorkspace('k6b-rule');
  const ruleId = defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'k6b-rule-create');
  const author = deps.store.db.prepare('SELECT created_by FROM automation_rule WHERE workspace_id = ? AND id = ?').get(workspaceId, ruleId).created_by;
  const input = { workspaceId, ...postTemplate(accId), idempotencyKey: 'k6b-rule-post' };
  const asOther = withOrigin(ruleOrigin(ruleId, 'event'), (origin) => getAction('post_entry').run({ ...deps, actor: `${author}_not`, origin }, input));
  refusedWith(asOther, 'input_not_bound');
  const otherVerb = withOrigin(ruleOrigin(ruleId, 'event'), (origin) => getAction('set_opening_balances').run({ ...deps, actor: author, origin }, { workspaceId, lines: [], idempotencyKey: 'k6b-rule-ob' }));
  refusedWith(otherVerb, 'input_not_bound');
  const asAuthor = withOrigin(ruleOrigin(ruleId, 'event'), (origin) => getAction('post_entry').run({ ...deps, actor: author, origin }, input));
  assert.equal(asAuthor.ok, true, JSON.stringify(asAuthor));
});

test('K6B-P12 release (R40): a release origin outside its own approval posts nothing (release_not_approving)', () => {
  const { fx, input, count } = retainerWorld();
  const before = count('journal_entry');
  const r = withOrigin(releaseOrigin('act_forged', 'grant'), (origin) => getAction('post_entry').run({ ...fx.deps, actor: 'studio', origin }, input('forged-release')));
  refusedWith(r, 'release_not_approving');
  assert.equal(count('journal_entry'), before);
});

test('K6B-P5b at dial auto, a call the seam refuses by origin writes no agent trace row either (the seam check is the first statement)', () => {
  const { fx, input, count, owner } = retainerWorld();
  assert.equal(getAction('set_agent_dial').run(owner, { workspaceId: fx.workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'dial-auto' }).ok, true);
  // Control: the agent's own call at auto posts and leaves its trace row.
  const calls0 = count('agent_call');
  const own = toolAnswer(callTool({ ...fx.deps, actor: 'agent', origin: seatOrigin('agent', 'mcp') }, 'post_entry', input('auto-own')));
  assert.equal(own.ok, true, JSON.stringify(own));
  const calls1 = count('agent_call');
  assert.ok(calls1 > calls0, 'the harness records a trace row for an agent call (else this probe proves nothing)');
  const before = { action: count('agent_action'), call: calls1, journal: count('journal_entry') };
  const r = toolAnswer(callTool({ ...fx.deps, actor: 'agent', origin: hostOrigin() }, 'post_entry', input('auto-host')));
  assert.equal(r.error, 'origin_not_admitted', JSON.stringify(r));
  assert.deepEqual({ action: count('agent_action'), call: count('agent_call'), journal: count('journal_entry') }, before, `trace rows: own call ${calls1 - calls0}`);
});

import { mintWorkspace } from '../api/support.mjs';

test("K6B-P13 tenant: a rule origin of book A posts nothing into book B (rule_unknown)", () => {
  const { deps, workspaceId, accId } = automationWorkspace('k6b-ten');
  const ruleId = defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'k6b-ten-create');
  const author = deps.store.db.prepare('SELECT created_by FROM automation_rule WHERE workspace_id = ? AND id = ?').get(workspaceId, ruleId).created_by;
  const other = mintWorkspace(deps, 'Fremd AG', 'k6b-ten-b');
  const entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(other.workspaceId).n;
  const r = withOrigin(ruleOrigin(ruleId, 'event'), (origin) =>
    getAction('post_entry').run({ ...deps, actor: author, origin }, { workspaceId: other.workspaceId, ...postTemplate(other.accId), idempotencyKey: 'k6b-ten-post' }),
  );
  refusedWith(r, 'rule_unknown');
  assert.equal(entries(), 0);
});
