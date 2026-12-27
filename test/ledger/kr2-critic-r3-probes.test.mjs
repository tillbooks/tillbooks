// @ts-nocheck
/**
 * KR2 code critic, round 3 (non-author). Probes against `claude/kr2-account-axis-rules` at `596b63c0b`, the KR2-R2-1
 * fix (`chainNetsToZero` over `reversalChainOf` and A03 `fiscalYearOf`) after the KR1 landing-fix and develop merges.
 *
 *   R3-P1  a seeded fuzz of reversal chains of length 1 to 6 through the real `reverse_entry`, members on different
 *          days and some dated before their target, under four fiscal-year starts (01-01, 04-01, 07-01, 10-01),
 *          against many ranges: the list must agree with the BOOKS (the untagged amount the chain leaves on the
 *          required account inside the range and the line's fiscal year), read with an independent fiscal-year
 *          function, never the code under review.
 *   R3-P2  the ruled later-fiscal-year revival (A01 §2b, L-39): pinned as recorded, with the books it leaves.
 *   R3-P3  `count` and `limit` with the json_each exclusion: limit N returns the first N of the full list, count agrees.
 *   R3-P4  a forged draft and a forged non-posted member at depth 3: no member.
 *   R3-P5  §H-TENANT: the other company (minted first) with another fiscal-year start; forged foreign rows at depth 3.
 *   R3-P6  `costing.writeoff_axis` through REST from the agent seat and an approved Vorschlag; the setting text's
 *          "no invoice posts a cost centre" checked on a real issued invoice.
 *   R3-P7  a large book (2'000 chains, 5'000 entries): the list stays linear and right.
 *
 * Fixtures are synthetic by construction: every company, account amount and date is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { approveDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { accountAxisRuleSet, axisMissingList } from '../../dist/core/accounts/index.js';
import { settingsSet, getSetting } from '../../dist/core/settings/settings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';

function world(name = 'Dritte Probe AG', key = 'kr2r3-ws', shared = undefined, fiscalYearStart = undefined) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  if (fiscalYearStart !== undefined) assert.equal(call('set_fiscal_config', { fiscalYearStart }).ok, true);
  const set = (k, value) => assert.equal(call('settings_set', { key: k, value, idempotencyKey: `set-${k}-${value}` }).ok, true);
  set('costing.account_rules', 'on');
  // Books hold reversals dated before their target (from before fix-reverse-early, or by this setting): the list has to read them.
  set('ledger.reverse_before_entry', 'allow');
  assert.equal(call('account_axis_rule_set', { accountId: accId('6500'), rule: 'required' }).ok, true);
  return { deps, db: deps.store.db, workspaceId, accId, call, set };
}
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const post = (w, key, date, amount = 4200) =>
  ok(w.call('post_entry', { date, description: 'Dritte', source: 'manual', idempotencyKey: key, lines: [{ account: w.accId('6500'), debit: amount }, { account: w.accId('1020'), credit: amount }] }), key).entryId;
const rev = (w, entryId, date, key) => ok(w.call('reverse_entry', { entryId, date, idempotencyKey: key }), key).reversalId;
const listed = (w, input = {}) => ok(w.call('axis_missing_list', { limit: 1000, ...input })).lines.map((l) => l.entryId);

/** An independent fiscal-year label (the year the fiscal year starts in), not A03's function. */
function fy(date, start) {
  const y = Number(date.slice(0, 4));
  return date.slice(5) >= start ? y : y - 1;
}
/** A small seeded PRNG (mulberry32) so a failure reproduces. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

// ----------------------------------------------------------------------------- R3-P1: the fuzz against the books

for (const start of ['01-01', '04-01', '07-01', '10-01']) {
  test(`R3-P1: chains of 1 to 6 members, fiscal year from ${start}: the list agrees with the books over every range`, () => {
    const w = world(`Kette ${start} AG`, `kr2r3-fz-${start}`, undefined, start);
    const rand = rng(Number(start.replace('-', '')) * 7919);
    const base = Date.UTC(2025, 5, 1);
    /** chains: [{ ids: [...], dates: [...] }] */
    const chains = [];
    for (let c = 0; c < 36; c += 1) {
      const length = 1 + (c % 6);
      let day = base + Math.floor(rand() * 700) * DAY;
      const amount = 100 * (c + 1);
      const ids = [post(w, `fz-${start}-${c}-0`, iso(day), amount)];
      const dates = [iso(day)];
      for (let d = 1; d < length; d += 1) {
        // Mostly later, sometimes the same day, sometimes BEFORE the member it reverses (the engine allows it).
        const step = Math.floor(rand() * 260) - 40;
        day += step * DAY;
        ids.push(rev(w, ids[d - 1], iso(day), `fz-${start}-${c}-${d}`));
        dates.push(iso(day));
      }
      chains.push({ ids, dates });
    }
    const books = w.db.prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.number = '6500' AND l.cost_center_id IS NULL`,
    );
    const net = new Map();
    for (const ch of chains) for (const id of ch.ids) net.set(id, books.get(id).n);
    const ranges = [{}];
    for (let i = 0; i < 40; i += 1) {
      const f = iso(base + Math.floor(rand() * 760) * DAY);
      const t = iso(base + Math.floor(rand() * 760) * DAY);
      const lo = f < t ? f : t;
      const hi = f < t ? t : f;
      ranges.push(i % 4 === 0 ? { from: lo } : i % 4 === 1 ? { to: hi } : { from: lo, to: hi });
    }
    // Non-vacuous: chains cross the fiscal year, members sit before their target, and both answers occur.
    assert.ok(chains.some((ch) => ch.dates.some((d) => fy(d, start) !== fy(ch.dates[0], start))), 'a chain crosses the fiscal year');
    assert.ok(chains.some((ch) => ch.dates.some((d, i) => i > 0 && d < ch.dates[i - 1])), 'a member is dated before its target');
    let seenListed = 0;
    let seenHidden = 0;
    for (const r of ranges) {
      const from = r.from ?? '0000-01-01';
      const to = r.to ?? '9999-12-31';
      const expected = [];
      for (const ch of chains) {
        const rootDate = ch.dates[0];
        if (rootDate < from || rootDate > to) continue;
        const year = fy(rootDate, start);
        let standing = 0;
        ch.ids.forEach((id, i) => {
          const d = ch.dates[i];
          if (d >= from && d <= to && fy(d, start) === year) standing += net.get(id);
        });
        if (standing !== 0) expected.push(ch.ids[0]);
        else if (ch.ids.length > 1) seenHidden += 1;
      }
      seenListed += expected.length;
      const got = listed(w, r);
      assert.deepEqual([...got].sort(), [...expected].sort(), `range ${JSON.stringify(r)}`);
      assert.equal(ok(w.call('axis_missing_list', r)).count, expected.length, `count ${JSON.stringify(r)}`);
    }
    assert.ok(seenListed > 50 && seenHidden > 50, `both answers occur: ${seenListed} listed, ${seenHidden} hidden`);
  });
}

// ------------------------------------------------------------- R3-P2: the ruled later-fiscal-year revival (L-39)

test('R3-P2 (ruled, A01 §2b, L-39): A and its storno in FY 2026, the storno of the storno in FY 2027: listed in neither year', () => {
  const w = world('Folgejahr AG', 'kr2r3-fj');
  const a = post(w, 'fj-a', '2026-12-10');
  const b = rev(w, a, '2026-12-20', 'fj-b');
  const c = rev(w, b, '2027-01-05', 'fj-c');
  assert.deepEqual(listed(w, { from: '2026-01-01', to: '2026-12-31' }), [], 'FY 2026 nets to zero: right for that year');
  assert.deepEqual(listed(w, { from: '2027-01-01', to: '2027-12-31' }), [], 'FY 2027: the revived amount is a reversal line, never listed');
  assert.deepEqual(listed(w), [], 'open range: A\'s year nets to zero');
  // The books FY 2027 carries CHF 42.00 untagged on the required 6500 (C), which no list names: recorded, ruled.
  const fy27 = w.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '6500' AND l.cost_center_id IS NULL
        AND e.date BETWEEN '2027-01-01' AND '2027-12-31'`,
    )
    .get(w.workspaceId).n;
  assert.equal(fy27, 4200);
  void c;
});

// ---------------------------------------------------------------------- R3-P3: count and limit with json_each

test('R3-P3: limit N returns the first N rows of the full list and count agrees, with hundreds of closed ids excluded', () => {
  const w = world('Grenze AG', 'kr2r3-lim');
  const open = [];
  for (let i = 0; i < 120; i += 1) {
    const date = `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
    const a = post(w, `lim-${i}`, date, 100 + i);
    const len = i % 4; // extra members: 0 open, 1 closed, 2 revived, 3 closed again
    let prev = a;
    for (let d = 1; d <= len; d += 1) prev = rev(w, prev, date, `lim-${i}-${d}`);
    if (len % 2 === 0) open.push(a);
  }
  const full = ok(w.call('axis_missing_list', { limit: 1000 }));
  assert.equal(full.count, open.length);
  assert.deepEqual([...full.lines.map((l) => l.entryId)].sort(), [...open].sort());
  for (const limit of [1, 7, 30, 59, 60, 61, 200]) {
    const r = ok(w.call('axis_missing_list', { limit }));
    assert.equal(r.count, open.length, `count at limit ${limit}`);
    assert.deepEqual(r.lines, full.lines.slice(0, limit), `rows at limit ${limit}`);
  }
  // With a range: the same agreement.
  const q2 = ok(w.call('axis_missing_list', { from: '2026-04-01', to: '2026-06-30', limit: 1000 }));
  const q2l = ok(w.call('axis_missing_list', { from: '2026-04-01', to: '2026-06-30', limit: 3 }));
  assert.equal(q2l.count, q2.count);
  assert.deepEqual(q2l.lines, q2.lines.slice(0, 3));
  assert.ok(q2.count > 0);
});

// ------------------------------------------------------------------- R3-P4: a non-posted member deep in the chain

test('R3-P4: a forged draft or non-posted member at depth 3 is no member: A, B, C stand and A lists', () => {
  for (const status of ['draft', 'void', 'discarded']) {
    const w = world(`Entwurf ${status} AG`, `kr2r3-dr-${status}`);
    const a = post(w, 'dr-a', '2026-03-02');
    const b = rev(w, a, '2026-03-05', 'dr-b');
    const c = rev(w, b, '2026-03-09', 'dr-c');
    w.db
      .prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES (?, ?, '2026-03-12', ?, ?, 'reversal', '2026-03-12T00:00:00Z')")
      .run(`kr2r3-${status}-d`, w.workspaceId, status, c);
    assert.deepEqual(listed(w), [a], status);
    assert.deepEqual(listed(w, { to: '2026-03-31' }), [a], status);
  }
});

// -------------------------------------------------------------------------------------------- R3-P5: §H-TENANT

test('R3-P5 §H-TENANT: the list reads OUR fiscal-year start, never the other company\'s (minted first)', () => {
  const deps = freshDeps();
  const o = world('Andere Juli AG', 'kr2r3-o', deps, '07-01');
  const w = world('Unsere Januar AG', 'kr2r3-w', deps, '01-01');
  // Ours: A 20.06.2026, its storno 05.07.2026. One calendar fiscal year: closed. Under a 07-01 start: two years, listed.
  const a = post(w, 'tfy-a', '2026-06-20');
  rev(w, a, '2026-07-05', 'tfy-b');
  assert.deepEqual(listed(w), [], 'our calendar year holds both');
  // Theirs, the same pair: two fiscal years, listed.
  const oa = post(o, 'tfy-oa', '2026-06-20');
  rev(o, oa, '2026-07-05', 'tfy-ob');
  assert.deepEqual(listed(o), [oa], 'their 07-01 year splits the pair');
  assert.deepEqual(listed(w), [], 'still closed in ours');
});

test('R3-P5 §H-TENANT: forged foreign rows at depth 3 and 4 naming our ids neither revive nor close our chains', () => {
  const deps = freshDeps();
  const o = world('Fremd Tief AG', 'kr2r3-o2', deps);
  const w = world('Eigen Tief AG', 'kr2r3-w2', deps);
  const a1 = post(w, 'td-a1', '2026-03-02');
  const b1 = rev(w, a1, '2026-03-04', 'td-b1');
  const c1 = rev(w, b1, '2026-03-06', 'td-c1'); // A1 revived: listed
  const a2 = post(w, 'td-a2', '2026-03-03');
  const b2 = rev(w, a2, '2026-03-05', 'td-b2');
  const c2 = rev(w, b2, '2026-03-07', 'td-c2');
  const d2 = rev(w, c2, '2026-03-08', 'td-d2'); // A2 closed again
  assert.deepEqual(listed(w), [a1]);
  const forge = deps.store.db.prepare(
    "INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES (?, ?, '2026-03-10', 'posted', ?, 'reversal', '2026-03-10T00:00:00Z')",
  );
  forge.run('kr2r3-f-c1', o.workspaceId, c1); // would close our A1 if the walk crossed
  forge.run('kr2r3-f-d2', o.workspaceId, d2); // would revive our A2 if the walk crossed
  assert.deepEqual(listed(w), [a1], 'their rows change nothing in ours');
  assert.deepEqual(listed(o), [], 'and nothing in theirs');
});

// ------------------------------------------------------------------ R3-P6: costing.writeoff_axis doors and text

test('R3-P6: costing.writeoff_axis set through REST from the agent seat lands only through the approved Vorschlag, and the write-off then books unmarked', () => {
  const t = setup();
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', embedder: true };
  const rest = handleRest('settings_set', { workspaceId: t.workspaceId, key: 'costing.writeoff_axis', value: 'carry_document_axis', idempotencyKey: 'r3-wo-rest' }, agent);
  assert.equal(rest.body.drafted, true, `the agent seat drafts: ${JSON.stringify(rest.body)}`);
  if (rest.body.drafted === true) {
    assert.equal(getSetting(t.ctx, 'costing.writeoff_axis'), 'exempt', 'a Vorschlag changes nothing until approved');
    const human = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.clock, ids: t.ids });
    const appr = approveDraftedAction(human, (name, input) => getAction(name).run({ ...agent, actor: 'studio' }, { workspaceId: t.workspaceId, ...input }), { actionId: rest.body.actionId });
    assert.notEqual(appr.ok, false, JSON.stringify(appr));
  } else {
    assert.equal(rest.body.ok, true, JSON.stringify(rest.body));
  }
  assert.equal(getSetting(t.ctx, 'costing.writeoff_axis'), 'carry_document_axis');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'r3-wo' });
  // The setting text: no invoice posts a cost centre today.
  const invCc = t.store.db
    .prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN document d ON d.posted_entry_id = l.entry_id WHERE d.id = ? AND l.cost_center_id IS NOT NULL')
    .get(inv.id).n;
  assert.equal(invCc, 0, 'the issued invoice posts no cost centre');
  const pay = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: GROSS_MINOR - 108,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR - 108, writeOffMinor: 108 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'r3-wo-pay',
  });
  assert.equal(pay.ok, true, JSON.stringify(pay));
  const marks = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND axis_exempt IS NOT NULL').get(pay.entryId).n;
  assert.equal(marks, 0, 'carry: no mark on the write-off');
  // Required 3805 now: the next write-off lists under warn (the text's promise).
  assert.equal(settingsSet(t.ctx, { key: 'costing.account_rules', value: 'on', idempotencyKey: 'r3-ar' }).ok, true);
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  assert.equal(axisMissingList(t.ctx, {}).count >= 1, true, 'the earlier unmarked write-off on 3805 lists');
});

// ---------------------------------------------------------------------------------- R3-P7: a large book, linear

test('R3-P7: 2\'000 chains (5\'000 entries) in one book: the list is right and fast', () => {
  const w = world('Gross Buch AG', 'kr2r3-big');
  const db = w.db;
  const insE = db.prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES (?, ?, ?, 'draft', ?, ?, ?)");
  const insL = db.prepare('INSERT INTO journal_line (id, entry_id, account_id, debit_minor, credit_minor, currency, base_debit_minor, base_credit_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const postE = db.prepare("UPDATE journal_entry SET status = 'posted' WHERE id = ?");
  const a6500 = w.accId('6500');
  const a1020 = w.accId('1020');
  let k = 0;
  const mk = (date, reverses, sign) => {
    const id = `big-${k++}`;
    insE.run(id, w.workspaceId, date, reverses, reverses === null ? 'manual' : 'reversal', `2026-01-01T00:00:${String(k).padStart(8, '0')}Z`);
    const d = sign > 0 ? 100 : 0;
    const c = sign > 0 ? 0 : 100;
    insL.run(`${id}-a`, id, a6500, d, c, 'CHF', d, c);
    insL.run(`${id}-b`, id, a1020, c, d, 'CHF', c, d);
    postE.run(id);
    return id;
  };
  const open = [];
  db.exec('BEGIN');
  for (let i = 0; i < 2000; i += 1) {
    const date = `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
    const a = mk(date, null, 1);
    const len = i % 4;
    let prev = a;
    for (let d = 1; d <= len; d += 1) prev = mk(date, prev, d % 2 === 0 ? 1 : -1);
    if (len % 2 === 0) open.push(a);
  }
  db.exec('COMMIT');
  const t0 = performance.now();
  const r = ok(w.call('axis_missing_list', { limit: 1000 }));
  const ms = performance.now() - t0;
  assert.equal(r.count, open.length);
  assert.equal(r.lines.length, 1000);
  assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
});
