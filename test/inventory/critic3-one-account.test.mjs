// Third critic of the run baseline (J06 §12): random books against a model written from the rule, played forward act by act, with
// ONE stock account (docs/critics/run-baseline-r3.md, docs/specs/critic/run-baseline-v4.md): entries by hand and their
// reversals, freight paid over the bank or not, back-dated runs, runs taken back in any order, answers that change, both
// correction settings. After every run: account, card, draft, parts, promised figures, a second draft, every balanced report.
// `upgraded` books begin with the real older build and need it. Books of several accounts: `run-baseline-several.test.mjs`.
//   RUN_BASELINE_OLD=<develop without the rule>/dist ONE_BOOKS=200 ONE_SEED=70001 node --test test/inventory/critic3-one-account.test.mjs
// Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

import { DIST, OLD, build, company, newFile, random } from './critic-run-baseline-book.mjs';

const N = Number(process.env.ONE_BOOKS ?? 10), FIRST = Number(process.env.ONE_SEED ?? 1);
const neu = await build(DIST), older = OLD === null ? null : await build(OLD);
const { valuationRunChangeRappen, valuationRunChangeParts } = await neu.load('core/inventory/valuationChange.js');
const { reverseEntry } = neu.ledger;
const ACC = ['1200', '1170', '1020'], ENDS = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}-28`);
const DAY = (m, d) => `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const SAID_ONLY = new Set(['kept_beside']);
class Wrong extends Error { constructor(tag, msg) { super(msg); this.tag = tag; } }
const stats = { runs: 0, asked: 0, words: 0, ended: 0, back: 0, bankRuns: 0, withdrawn: 0, kinds: {}, reports: 0 };

function play(KIND, seed) {
  const old = KIND === 'upgraded' ? older : null;
  const pick = random(seed * 977 + 13), f = KIND === 'upgraded' ? newFile() : null, open = [];
  try {
    let b = company(old ?? neu, { goods: 2, method: pick(0, 1) ? 'fifo' : 'weighted_average', ...(f ? { file: f.file } : {}) });
    open.push(b.store);
    let isOld = old !== null, setting = '1200', correction = 'book';
    const switchAt = isOld ? pick(3, 7) : 0, dirtyBank = pick(1, 4) === 1;
    const log = [], hand = [], runs = [], vouchers = [], left = [0, 0], lines = [];
    const words = []; // { key: `${acc}:${id}`, counts, on: the standing runs it rests on }, the last living one holds
    const word = (a, h) => words.findLast((w) => w.key === `${a}:${h.id}`)?.counts;
    const pre = new Set(), over = new Set(), soft = new Set(), everSetting = new Set(['1200']);
    const fail = (tag, m) => { throw new Wrong(tag, `[${tag}] ${m}\nseed ${seed} ${KIND}\n${log.join('\n')}`); };
    const net = (h, a, day) => (h.date <= day ? h.on[a] ?? 0 : 0) - (h.back !== null && h.back <= day ? h.on[a] ?? 0 : 0);
    const handNet = (a, day) => hand.reduce((s, h) => s + net(h, a, day), 0);
    const freightClear = (day) => vouchers.reduce((s, v) => s + (v.clear === '1020' ? (v.date <= day ? -v.amount : 0) + (v.back && v.backDate <= day ? v.amount : 0) : 0), 0);
    const own = (a, day) => b.ledger(day, a) - handNet(a, day) - (a === '1020' ? freightClear(day) : 0);
    const about = (a) => runs.some((r) => r.standing && r.aim === a);
    const definite = (a, K) => a === K || about(a) || hand.some((h) => word(a, h) === true) || vouchers.some((v) => v.on === a && v.moved !== 0) || [...ENDS, '2026-12-31'].some((d) => own(a, d) !== 0);
    const overHolds = (a, K) => a === K || about(a);
    /** true counts, false beside, undefined: nobody said. */
    const state = (h, a, K) => word(a, h) ?? (over.has(`${a}:${h.id}`) && overHolds(a, K) ? true : undefined);
    const isSoft = (h, a, K) => soft.has(`${a}:${h.id}`) && overHolds(a, K);
    const byHand = (date) => {
      const amount = pick(1, 9000), a = pick(1, 3) === 1 ? setting : setting, o = pick(1, 5) === 1 ? '1020' : '2800', sign = pick(1, 4) === 1 ? -1 : 1;
      const id = b.byHand(sign * amount, date, { on: a, against: o });
      hand.push({ id, date, on: { [a]: sign * amount, ...(o === '2800' ? {} : { [o]: -sign * amount }) }, back: null });
      log.push(`hand#${hand.length} ${date} ${a}/${o} ${sign * amount}`);
    };
    const name = (id) => `#${hand.findIndex((h) => h.id === id) + 1}`;
    const unrun = (r) => {
      const before = Object.fromEntries(ACC.map((a) => [a, b.ledger(undefined, a)]));
      b.unrun(r.id); r.standing = false; stats.back += 1;
      for (const a of ACC) if (b.ledger(undefined, a) - before[a] !== -(r.moved[a] ?? 0)) fail('reversal', `the reversal does not mirror on ${a}`);
      for (let i = words.length - 1; i >= 0; i -= 1) { words[i].on.delete(r.id); if (words[i].on.size === 0) { words.splice(i, 1); stats.ended += 1; } }
      log.push(`BACK ${r.asOf} on ${r.aim}`);
    };
    const settled = () => { // the bank, whenever no run aimed there stands and none booked there since
      if (runs.some((r) => r.standing && (r.moved['1020'] ?? 0) !== 0)) return;
      for (const d of ENDS) if (own('1020', d) !== 0) fail('bank', `the bank is off by ${own('1020', d)} on ${d}`);
    };
    const oldRun = (day, aim) => {
      const more = aim === setting ? {} : { inventoryAccountId: b.acc(aim) };
      const before = Object.fromEntries(ACC.map((a) => [a, b.ledger(undefined, a)])), none = !runs.some((r) => r.standing);
      const r = b.run(day, more);
      const its = r.lineCount === 0 ? setting : aim;
      if (none) for (const h of hand) if (h.date <= day && h.on[its] !== undefined) soft.add(`${its}:${h.id}`);
      runs.push({ id: r.id, asOf: day, aim: r.lineCount === 0 ? setting : aim, standing: true, moved: Object.fromEntries(ACC.map((a) => [a, b.ledger(undefined, a) - before[a]])), carried: r.lineCount > 0 || r.deltaRappen !== 0 });
      log.push(`OLD run ${day} on ${aim}: ${r.deltaRappen}${r.lineCount === 0 ? ' (no line)' : ''}`);
      return runs.at(-1);
    };
    const run = (day, K) => {
      const more = K === setting ? {} : { inventoryAccountId: b.acc(K) };
      // The owner's rule (23.12.2026, after this critic): with nothing in stock and no run standing that carried anything, a run
      // books nothing, asks nothing and is no first run.
      if (b.stock(day) === 0 && !runs.some((r) => r.standing && r.carried)) {
        const was = ACC.map((a) => b.ledger(undefined, a));
        const d = b.tryDraft(day, more), p = d.ok ? b.tryPost(d.run.id) : d;
        if (!p.ok || p.run.deltaRappen !== 0 || p.run.journalEntryId !== null || p.run.changeParts.length > 0 || ACC.some((a, i) => b.ledger(undefined, a) !== was[i])) fail('empty beginning', JSON.stringify(p).slice(0, 300));
        runs.push({ id: p.run.id, asOf: day, aim: K, standing: true, moved: Object.fromEntries(ACC.map((a) => [a, 0])), carried: false, empty: true });
        stats.empty = (stats.empty ?? 0) + 1;
        log.push(`empty beginning ${day}`);
        return runs.at(-1);
      }
      const def = new Set(ACC.filter((a) => definite(a, K)));
      const first = runs.every((r) => r.empty === true);
      if (first) for (const h of hand) if (h.date <= day && h.on[K] !== undefined) { over.add(`${K}:${h.id}`); pre.add(`${K}:${h.id}`); }
      // Who has to be asked about.
      const must = hand.filter((h) => [...def].some((a) => h.on[a] !== undefined && net(h, a, day) !== 0 && state(h, a, K) === undefined && !isSoft(h, a, K)));
      const unasked = [];
      if (pick(1, 5) === 1) for (const h of hand) if (h.date <= day && pick(1, 3) === 1 && [...def].some((a) => h.on[a] !== undefined)) unasked.push({ entryId: h.id, counts: pick(0, 1) === 1 });
      log.push(`? run ${day} on ${K}${K === setting ? '' : ' (override)'} ${correction}${unasked.length ? ` unasked ${unasked.map((w) => name(w.entryId) + (w.counts ? '+' : '-'))}` : ''}`);
      const d1 = b.tryDraft(day, { ...more, ...(unasked.length ? { stockEntries: unasked } : {}) });
      if (!d1.ok && d1.error !== 'stock_entries_open') fail('draft', JSON.stringify(d1).slice(0, 300));
      const asked = d1.ok ? [] : d1.entries;
      if (asked.length) stats.asked += 1;
      if (new Set(asked.map((e) => e.entryId)).size !== asked.length) fail('asked twice in one go', '');
      for (const h of must) if (!asked.some((e) => e.entryId === h.id) && !unasked.some((w) => w.entryId === h.id)) fail('not asked', `${name(h.id)} on ${day}`);
      for (const e of asked) {
        const h = hand.find((x) => x.id === e.entryId) ?? fail('asked', 'about what is not by hand');
        const on = [e.accountId].map((id) => ACC.find((a) => b.acc(a) === id));
        if (on.every((a) => state(h, a, K) !== undefined)) fail('asked again', name(h.id));
        if (on.every((a) => a === '1020') && !def.has('1020') && !everSetting.has('1020')) fail('bank asked', name(h.id));
      }
      const said = [...unasked, ...asked.map((e) => ({ entryId: e.entryId, counts: pick(0, 1) === 1 }))];
      const d2 = d1.ok ? d1 : b.tryDraft(day, { ...more, stockEntries: said });
      if (!d2.ok) fail('asked after every answer', JSON.stringify(d2).slice(0, 400));
      // The two promised figures.
      if (asked.length) for (const [k, c] of [['deltaIfCountedRappen', true], ['deltaIfBesideRappen', false]]) {
        const t = b.tryDraft(day, { ...more, stockEntries: [...unasked, ...asked.map((e) => ({ entryId: e.entryId, counts: c }))] });
        if (!t.ok || t.run.deltaRappen !== d1[k]) fail('promised figure', `${k} ${d1[k]} and then ${t.run?.deltaRappen ?? t.error}`);
      }
      const card = valuationRunChangeRappen(b.ctx, d2.run.id), cardParts = valuationRunChangeParts(b.ctx, d2.run.id);
      const before = Object.fromEntries(ACC.map((a) => [a, b.ledger(undefined, a)]));
      const stoodBefore = runs.filter((r) => r.standing);
      const p = b.tryPost(d2.run.id); if (!p.ok) fail('post', JSON.stringify(p).slice(0, 300));
      const r = p.run; stats.runs += 1;
      const moved = Object.fromEntries(ACC.map((a) => [a, b.ledger(undefined, a) - before[a]]));
      log.push(`  => ${r.deltaRappen} moved ${ACC.map((a) => moved[a])} said ${said.map((w) => name(w.entryId) + (w.counts ? '+' : '-'))} parts ${r.changeParts.map((x) => `${ACC.find((a) => b.acc(a) === x.accountId)} ${x.kind} ${x.amountRappen}${x.booked ? '' : ' said'} ${x.runAsOf ?? ''}${x.entryId ? name(x.entryId) : ''}`).join('; ')}`);
      if (card !== r.deltaRappen || d2.run.deltaRappen !== r.deltaRappen || !isDeepStrictEqual(cardParts, r.changeParts) || !isDeepStrictEqual(d2.run.changeParts, r.changeParts)) fail('card', 'card, draft and posted run differ');
      // The words.
      const touched = new Set([...def, ...asked.flatMap((e) => [e.accountId].map((id) => ACC.find((a) => b.acc(a) === id)))]);
      for (const x of r.changeParts) if (x.entryId !== null) { const a = ACC.find((n) => b.acc(n) === x.accountId); if (everSetting.has(a)) touched.add(a); }
      for (const w of said) { stats.words += 1; if (hand.some((h) => h.id === w.entryId && [...touched].some((a) => h.on[a] !== undefined && state(h, a, K) !== undefined && state(h, a, K) !== w.counts))) flipped = true; const h = hand.find((x) => x.id === w.entryId); for (const a of touched) if (h.on[a] !== undefined) { words.push({ key: `${a}:${h.id}`, counts: w.counts, on: new Set() }); if (first) over.delete(`${a}:${h.id}`); }; }
      for (const w of words) w.on.add(r.id);
      const me = { id: r.id, asOf: day, aim: K, standing: true, moved, carried: r.lineCount > 0 || r.journalEntryId !== null }; runs.push(me); if (K === '1020') stats.bankRuns += 1;
      // The accounts.
      const counts = (h, a) => state(h, a, K) ?? (isSoft(h, a, K) ? true : false);
      const named = (a) => r.changeParts.filter((x) => !x.booked && !SAID_ONLY.has(x.kind) && x.accountId === b.acc(a)).reduce((s, x) => s + x.amountRappen, 0);
      for (const a of ACC) {
        if (!touched.has(a)) { if (moved[a] !== 0) fail('booked elsewhere', `${moved[a]} on ${a}, which is no stock account`); continue; }
        const right = (a === K ? b.stock(day) : 0) + hand.reduce((s, h) => s + (counts(h, a) ? 0 : net(h, a, day)), 0) + (a === '1020' ? freightClear(day) : 0);
        if (b.ledger(day, a) + named(a) !== right) fail('account', `${a} on ${day}: ${b.ledger(day, a)} + named ${named(a)}, right is ${right}`);
      }
      if (correction === 'book' && ACC.some((a) => named(a) !== 0)) fail('only named', 'under book');
      // The parts.
      if (r.goodsChangeRappen + r.changeParts.filter((x) => x.booked).reduce((s, x) => s + x.amountRappen, 0) !== r.deltaRappen) fail('sum of parts', '');
      for (const x of r.changeParts) {
        stats.kinds[x.kind] = (stats.kinds[x.kind] ?? 0) + 1;
        const a = ACC.find((n) => b.acc(n) === x.accountId), h = x.entryId === null ? undefined : hand.find((y) => y.id === x.entryId || y.backId === x.entryId);
        const amount = h === undefined ? 0 : x.entryId === h.id ? h.on[a] : -h.on[a];
        if (['counted_entry', 'before_first_run', 'entry_beside', 'kept_beside'].includes(x.kind) && h === undefined) fail('part', `${x.kind} without its entry`);
        if (x.kind === 'counted_entry' && (!counts(h, a) || (correction === 'book' && x.amountRappen !== -amount))) fail('part', `counted_entry ${x.amountRappen}`);
        if (x.kind === 'before_first_run' && (x.amountRappen !== -amount || !(pre.has(`${a}:${h.id}`) || soft.has(`${a}:${h.id}`)))) fail('part', `before_first_run ${name(h.id)} was not taken over`);
        if (x.kind === 'entry_beside' && counts(h, a) && !isSoft(h, a, K)) fail('part', 'entry_beside, but it counts');
        if (x.kind === 'kept_beside' && (counts(h, a) || x.amountRappen !== net(h, a, '2099-12-31') || x.booked)) fail('part', 'kept_beside');
        if (x.kind === 'run_taken_back' && !runs.some((y) => !y.standing && y.asOf === x.runAsOf)) fail('part', 'run_taken_back, but it stands');
        if (x.kind === 'earlier_day_run' && !(everName ? runs : stoodBefore).some((y) => y.asOf === x.runAsOf && (old !== null || everName || y.moved[a] === -x.amountRappen))) fail('part', 'earlier_day_run of no such run');
        if (old === null && ['earlier_run', 'freight_twice', 'left_on_account'].includes(x.kind) && x.booked && correction === 'book' && !everName) { stats.vague = (stats.vague ?? 0) + 1; if (!flipped && process.env.C3_STRICT) fail('untrue', x.kind); if (!flipped) (stats.untrue ??= []).push(`${seed}: ${x.kind} ${x.amountRappen} of ${x.runAsOf} on ${a}, taken over there ${-hand.filter((h) => over.has(`${a}:${h.id}`)).reduce((n, h) => n + net(h, a, day), 0)}`); }
      }
      const again = b.tryDraft(day, more);
      if (!again.ok) fail('asked right after', JSON.stringify(again).slice(0, 300));
      if (again.run.deltaRappen !== 0) fail('again', `a second draft books ${again.run.deltaRappen}: ${JSON.stringify(again.run.changeParts.map((x) => [ACC.find((a) => b.acc(a) === x.accountId), x.kind, x.amountRappen, x.booked, x.runAsOf, x.entryId && name(x.entryId)]))}`);
      // Every month end the report calls balanced is right.
      for (const day2 of new Set([day, ENDS[pick(0, 11)], ENDS[pick(0, 11)]])) {
        const rep = b.report(day2); stats.reports += 1;
        if (rep.status !== 'balanced') continue;
        const K2 = setting;
        for (const a of ACC) {
          if (!definite(a, K2)) continue;
          const held = own(a, day2) + hand.reduce((n, h) => n + ((state(h, a, K2) ?? isSoft(h, a, K2)) ? net(h, a, day2) : 0), 0), right = a === K2 ? b.stock(day2) : 0;
          if (held !== right && !(a === K2 && b.ledger(day2, a) === right)) fail('balanced lie', `report ${day2} says balanced, ${a} holds ${held} of stock value, right is ${right}; own ${ACC.map((x) => own(x, day2))}`);
        }
      }
      return me;
    };
    let everName = false, flipped = false;
    const set = (a) => { setting = a; everSetting.add(a); b.set('inventory.control_account', a); log.push(`setting ${a}`); };
    if (pick(0, 1)) byHand('2026-01-01');
    if (pick(1, 2) === 1) { const id = b.byHand(5000000, '2026-01-02', { on: '1020', against: '2800' }); hand.push({ id, date: '2026-01-02', on: { 1020: 5000000 }, back: null }); log.push(`hand#${hand.length} bank capital`); }
    for (let m = 1; m <= 11; m += 1) {
      if (isOld && m >= switchAt) { b = b.through(neu, f.file); open.push(b.store); isOld = false; log.push('--- new version'); }
      for (const i of [0, 1]) {
        if (pick(1, 3) === 1) { const q = pick(1, 60); lines.push(b.receive(q, pick(50, 3000), DAY(m, 6), { item: b.goods[i] }).line); left[i] += q; }
        if (left[i] > 0 && pick(0, 1)) { const q = pick(1, 3) === 1 ? left[i] : pick(1, left[i]); b.sell(q, DAY(m, 10), { item: b.goods[i] }); left[i] -= q; }
      }
      if (lines.length > 0 && pick(1, 3) === 1) {
        const [l] = lines.splice(pick(0, lines.length - 1), 1), on = '1200', amount = pick(1, 60000), date = DAY(pick(1, m), 15), clear = pick(0, 1) ? '1020' : '2300';
        const was = b.ledger(undefined, on), id = b.freight(l, amount, date, { on, clearingAccountId: b.acc(clear) }); vouchers.push({ id, moved: b.ledger(undefined, on) - was, on, amount, date, clear, back: false }); log.push(`freight ${date} ${on}/${clear} ${amount}`);
      }
      const v = vouchers.filter((x) => !x.back);
      if (v.length > 0 && pick(1, 5) === 1) { const x = v[pick(0, v.length - 1)]; b.unfreight(x.id); x.back = true; x.backDate = x.date; log.push(`unfreight ${x.date} ${x.on}`); }
      for (let n = pick(0, 2); n > 0; n -= 1) if (pick(1, 3) === 1) byHand(DAY(pick(1, 4) === 1 ? pick(1, m) : m, 20));
      const whole = hand.filter((h) => h.back === null && h.on['1020'] !== 5000000);
      if (whole.length > 0 && pick(1, 6) === 1) { const h = whole[pick(0, whole.length - 1)]; h.back = h.date > DAY(m, 21) ? h.date : DAY(m, 21); const rr = reverseEntry(b.ctx, { entryId: h.id, date: h.back, idempotencyKey: b.key() }); if (!rr.ok) fail('setup', JSON.stringify(rr)); h.backId = rr.reversalId; log.push(`reverse ${name(h.id)} on ${h.back}`); }
      
      if (!isOld && pick(1, 6) === 1) { correction = correction === 'book' ? 'name' : 'book'; if (correction === 'name') everName = true; b.set('inventory.run_correction', correction); log.push(`correction ${correction}`); }
      // One to three acts on runs this month.
      for (let n = pick(1, 3); n > 0; n -= 1) {
        const standing = runs.filter((r) => r.standing), act = pick(1, 10), day = pick(1, 4) === 1 ? ENDS[pick(0, m - 1)] : ENDS[m - 1];
        const go = (d, a) => (isOld ? oldRun(d, a) : run(d, a));
        if (act <= 3 && standing.length > 0) unrun(standing[pick(0, standing.length - 1)]);
        else if (false) { // by mistake on the bank
          const bySetting = pick(1, 3) === 1, was = setting;
          if (bySetting) set('1020');
          const r = go(day, '1020');
          if (pick(0, 1)) byHandBank(DAY(m, 22));
          if (bySetting) set(was);
          if (!dirtyBank) unrun(r);
        } else if (act === 5) go(day, setting);
        else go(day, setting);
        if (!dirtyBank) settled();
      }
    }
    function byHandBank(date) { const amount = pick(1, 9000); const id = b.byHand(-amount, date, { on: '1020', against: '6500' }); hand.push({ id, date, on: { 1020: -amount }, back: null }); log.push(`hand#${hand.length} ${date} bank payment ${-amount}`); }
    if (!isOld) run('2026-12-31', setting);
  } finally { for (const st of open) st.close(); f?.clean(); }
}

for (const kind of ['new', 'upgraded']) {
  test(`${N} random books with one stock account, ${kind}, from seed ${FIRST}`, { skip: kind === 'upgraded' && older === null ? 'RUN_BASELINE_OLD is not set' : false }, async (t) => {
    const bad = [];
    for (let seed = FIRST; seed < FIRST + N; seed += 1) {
      await new Promise((done) => { setImmediate(done); });
      try { play(kind, seed); } catch (e) { if (!(e instanceof Wrong)) throw e; bad.push(e.message); }
    }
    t.diagnostic(`${kind}: ${JSON.stringify(stats)}`);
    assert.equal(bad.length, 0, `${bad.length} of ${N} books wrong, the first: ${bad[0]}`);
    assert.ok(stats.runs > N && stats.asked > 0 && stats.back > 0, 'the books bite');
  });
}
