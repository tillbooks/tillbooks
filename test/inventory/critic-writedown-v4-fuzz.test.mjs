// Critic of 122780c27 (stock write-downs, 23.12.2026): random books by two builds on one file. The older build books the old
// runs itself; freight, entries by hand, transfers, adjustments and their reversals, late movements, a change of method, all
// statement acts, runs with given values, drafts that wait. Synthetic data only. Runs from test/inventory/.
//   RUN_BASELINE_OLD=<older dist> CRIT_BOOKS=60 CRIT_SEED=1 node --test test/inventory/critic-writedown-v4-fuzz.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIST, OLD, build, company, must, newFile, open as openBook, random } from './critic-run-baseline-book.mjs';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { handleRest } from '../../dist/api/rest.js';

const BOOKS = Number(process.env.CRIT_BOOKS ?? 40), SEED = Number(process.env.CRIT_SEED ?? 1);
const N = OLD === null ? null : await build(DIST), O = OLD === null ? null : await build(OLD);
const DAYS = ['2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31'];
const END = '9999-12-31';

for (const method of (process.env.CRIT_METHODS ?? 'weighted_average,fifo').split(',')) {
  test(`fuzz ${method}`, { timeout: 3_600_000, skip: OLD === null ? 'RUN_BASELINE_OLD is not set' : false }, async () => {
    const n = {}; const count = (k) => { n[k] = (n[k] ?? 0) + 1; };
    const bad = [];
    const f = newFile();
    const first = company(N, { file: f.file });
    const oldStore = new O.store.SqliteStore({ clock: first.clock, location: f.file });
    for (let round = 0; round < BOOKS; round += 1) {
      await new Promise((done) => setImmediate(done)); globalThis.gc?.();
      const r = random(SEED * 7919 + round * 31 + method.length);
      const shared = { store: first.store, clock: first.clock, ids: first.ids };
      const c = company(N, { ...shared, method, goods: 2 });
      const o = openBook(O, { store: oldStore, clock: c.clock, ids: c.ids, ws: c.ws, place: c.place, vendor: c.vendor, goods: c.goods });
      const other = company(N, { store: c.store, clock: c.clock, ids: c.ids, name: 'Andere AG', method });
      const log = [];
      try {
        const inv = N.inventory;
        const rest = (verb, input, cc = c) => handleRest(verb, { workspaceId: cc.ws, ...input }, { store: cc.store, clock: cc.clock, ids: cc.ids }).body;
        // The other company: one item written down, never touched again.
        inv.inventoryMove(other.ctx, { itemId: other.goods[0], locationId: other.place, qty: 10, movementType: 'receipt', unitCostMinor: 1000, effectiveDate: '2026-08-01', idempotencyKey: c.key() });
        must(rest('inventory_writedown_set', { itemId: other.goods[0], asOf: DAYS[0], netRealisableValueMinor: 700, idempotencyKey: 'same' }, other), 'other set');
        const otherRows = () => c.db.prepare('SELECT * FROM inventory_writedown WHERE workspace_id = ?').all(other.ws);
        const otherBefore = JSON.stringify(otherRows());
        const places = [c.place];
        for (const name of ['Halle B', 'Halle C']) places.push(must(upsertStockLocation(c.ctx, { name, idempotencyKey: c.key() }), 'loc').location.id);
        const reason = must(N.inventory.inventoryReasonCreate(c.ctx, { code: 'bruch', name: 'Bruch', category: 'shrinkage', idempotencyKey: c.key() }), 'reason'); const reasonId = (reason.reason ?? reason.reasonCode).id;
        const held = c.goods.map(() => places.map(() => 0));
        const lines = [], vouchers = [], olds = [], runs = [], adjs = [];
        const dayIn = (i) => (r(0, 2) === 0 ? DAYS[i] : `${DAYS[i].slice(0, 8)}${String(r(1, 28)).padStart(2, '0')}`);
        const goods = (cc, i) => {
          const it = r(0, 1), at = r(0, 2), q = r(1, 40), a = r(0, 9), day = dayIn(i);
          const have = held[it][at];
          if (a < 4 || have === 0) { const p = r(1, 1500); const g = cc.receive(q, p, day, { item: c.goods[it], place: places[at] }); lines.push({ line: g.line, day }); held[it][at] += q; log.push(`${day} +${q}@${p} i${it} p${at}`); }
          else if (a < 6) { const s = Math.min(q, have); const out = cc.b.inventory.inventoryMove(cc.ctx, { itemId: c.goods[it], locationId: places[at], qty: -s, movementType: 'issue', effectiveDate: day, idempotencyKey: c.key() }); if (out.ok) { held[it][at] -= s; log.push(`${day} -${s} i${it} p${at}`); } }
          else if (a < 8) { const to = (at + 1 + r(0, 1)) % 3, s = Math.min(q, have); const out = cc.b.inventory.inventoryTransfer(cc.ctx, { itemId: c.goods[it], fromLocationId: places[at], toLocationId: places[to], qty: s, effectiveDate: day, idempotencyKey: c.key() }); if (out.ok) { held[it][at] -= s; held[it][to] += s; log.push(`${day} ${s} i${it} p${at}->p${to}`); } }
          else { const s = Math.min(q, have); const out = cc.b.inventory.inventoryAdjust(cc.ctx, { itemId: c.goods[it], locationId: places[at], qtyDelta: -s, reasonCodeId: reasonId, effectiveDate: day, idempotencyKey: c.key() }); count(out.ok ? 'adjust' : `adjust ${out.error}`); if (out.ok) { held[it][at] -= s; adjs.push({ id: out.adjustment.id, it, at, s }); log.push(`${day} adj -${s} i${it} p${at}`); } }
        };
        for (let i = 0; i < 3; i += 1) goods(o, 0);
        goods(o, 1);
        // Answer what stands on the account by hand, at random, until the draft is there or another refusal comes.
        const draft = (cc, asOf, more = {}) => {
          let out = cc.tryDraft(asOf, more);
          if (!out.ok && out.error === 'stock_entries_open') { count('entries asked'); out = cc.tryDraft(asOf, { ...more, stockEntries: out.entries.map((e) => ({ entryId: e.entryId, counts: r(0, 1) === 0 })) }); }
          return out;
        };
        const oldRun = (i) => {
          const asOf = DAYS[i];
          const nrv = Object.fromEntries(c.goods.filter(() => r(0, 2) > 0).map((id) => [id, r(0, 1300)]));
          const d = o.tryDraft(asOf, { netRealisableValues: nrv });
          if (!d.ok) { count(`old ${d.error}`); return; }
          const p = o.tryPost(d.run.id);
          if (!p.ok) { count(`old post ${p.error}`); return; }
          olds.push({ id: d.run.id, asOf }); log.push(`OLD ${asOf} ${JSON.stringify(Object.values(nrv))} = ${p.run.totalValueRappen} (${p.run.deltaRappen})`); count('old run');
        };
        for (let i = r(0, 1); i < 4; i += r(1, 2)) { goods(o, i); oldRun(i); }

        const values = (asOf) => {
          const p = must(rest('inventory_valuation_preview', { asOf }), 'preview');
          const loc = must(rest('inventory_valuation_preview', { asOf, valueByLocation: true }), 'by place');
          assert.equal(loc.totalValueMinor, p.totalValueMinor, `places add up ${asOf}`);
          for (const x of [...p.items, ...loc.items]) assert.ok(x.totalValueMinor >= 0 && x.totalValueMinor <= x.costValueMinor && x.writeDownMinor >= 0, `0 <= value <= cost ${asOf} ${JSON.stringify(x).slice(0, 300)}`);
          for (const it of c.goods) {
            const rows = loc.items.filter((x) => x.itemId === it), one = p.items.find((x) => x.itemId === it);
            if (one) assert.equal(rows.reduce((s, x) => s + x.totalValueMinor, 0), one.totalValueMinor, `item is its places ${asOf}`);
          }
          return { total: p.totalValueMinor, open: p.openWriteDowns.map((x) => x.itemId).sort(), v: Object.fromEntries(p.items.map((x) => [x.itemId, x.totalValueMinor])), cost: Object.fromEntries(p.items.map((x) => [x.itemId, x.costValueMinor])) };
        };
        const all = () => Object.fromEntries([...DAYS, '2026-12-15', END].map((d) => [d, values(d)]));
        const nActs = () => c.db.prepare('SELECT COUNT(*) n FROM inventory_writedown WHERE workspace_id = ?').get(c.ws).n;
        const nEntries = () => c.db.prepare('SELECT COUNT(*) n FROM journal_entry WHERE workspace_id = ?').get(c.ws).n;
        /** Look, answer, look again; what was promised is what is there and what the next run books. */
        const takeover = (asOf, some) => {
          const q = must(rest('inventory_writedown_takeover_preview', { asOf }), 'q');
          if (q.openCount === 0) return false;
          const before = all();
          const picked = some ? [q.items[r(0, q.items.length - 1)]] : q.items;
          const ls = picked.map((i) => { const said = i.rows.map((x) => x.unitValueRappen).filter((v) => v !== null); return r(0, 2) === 0 ? { itemId: i.itemId, atCost: true } : { itemId: i.itemId, netRealisableValueMinor: r(0, 1) && said.length ? said[r(0, said.length - 1)] : r(0, 1500) }; });
          const shown = must(rest('inventory_writedown_takeover_preview', { asOf, lines: ls }), 'shown');
          assert.equal(shown.seen, q.seen, 'typing does not change the proof');
          const input = { asOf, lines: ls, seen: q.seen, idempotencyKey: c.key() };
          const out = rest('inventory_writedown_takeover', input);
          log.push(`TAKEOVER ${asOf} ${JSON.stringify(ls.map((l) => l.netRealisableValueMinor ?? 'cost'))} ${out.ok ? '' : out.error}`);
          must(out, 'takeover'); count('takeover');
          const rows = nActs();
          assert.deepEqual(rest('inventory_writedown_takeover', input), out, 'replay answers the same');
          assert.equal(nActs(), rows, 'replay writes no row');
          const after = all();
          for (const l of ls) {
            const s = shown.items.find((x) => x.itemId === l.itemId), a = out.items.find((x) => x.itemId === l.itemId);
            assert.equal(after[asOf].v[l.itemId], s.valueAfterRappen, 'the value after is the one shown');
            assert.equal(a.valueRappen, s.valueAfterRappen); assert.equal(a.raised, s.raised); assert.deepEqual(a.replaced.map((x) => x.id), s.replaced.map((x) => x.id)); assert.deepEqual(a.notReached.map((x) => x.id), s.notReached.map((x) => x.id));
            if (l.atCost) assert.equal(after[asOf].v[l.itemId], after[asOf].cost[l.itemId], 'at cost is cost');
            assert.ok(!after[asOf].open.includes(l.itemId), 'answered');
          }
          for (const d of Object.keys(before)) for (const id of c.goods) if (!ls.some((l) => l.itemId === id) || d < asOf || !before[d].open.includes(id)) {
            assert.equal(after[d].v[id], before[d].v[id], `day ${d} was not open and changed`);
            assert.equal(after[d].open.includes(id), before[d].open.includes(id), `question on ${d}`);
          }
          if (shown.nextRunDeltaRappen !== null && shown.unanswered === 0) {
            const d = c.tryDraft(asOf);
            if (d.ok) { assert.equal(d.run.deltaRappen, shown.nextRunDeltaRappen, 'the next run books what was shown'); const p = c.tryPost(d.run.id); if (p.ok) { runs.push(d.run.id); assert.equal(p.run.deltaRappen, shown.nextRunDeltaRappen); log.push(`RUN ${asOf} = ${p.run.totalValueRappen} (${p.run.deltaRappen})`); count('takeover then run'); } else assert.equal(p.error, 'later_run_booked'); }
            else { assert.equal(d.error, 'stock_entries_open'); count('takeover, entries open'); }
          }
          return true;
        };
        all();
        for (let step = 0; step < 16; step += 1) {
          const act = r(0, 15), i = r(0, DAYS.length - 1), asOf = DAYS[i];
          if (act <= 1) goods(c, r(1, 5));
          else if (act === 2 && lines.length > 0) {
            const l = lines.splice(r(0, lines.length - 1), 1)[0];
            const amount = r(100, 9000), day = DAYS.find((d) => d >= l.day) ?? DAYS[5];
            const v = N.procurement.landedCostVoucherCreate(c.ctx, { costLines: [{ componentType: 'freight', amountMinor: amount }], targetGrLineIds: [l.line], effectiveDate: day, allocationMethod: 'by_value', inventoryAccountId: c.acc('1200'), clearingAccountId: c.acc('2300'), varianceAccountId: c.acc('4000'), idempotencyKey: c.key() });
            if (!v.ok) { count(`voucher ${v.error}`); continue; }
            const e = nEntries();
            let ok = N.procurement.landedCostAllocateConfirm(c.ctx, { voucherId: v.voucher.id, idempotencyKey: c.key() });
            for (let t = 0; !ok.ok && ok.error === 'old_write_downs_open' && t < 6; t += 1) {
              count('freight asked');
              assert.equal(nEntries(), e, 'nothing in the books');
              const q = must(rest('inventory_writedown_takeover_preview', { asOf: ok.asOf }), 'q');
              const ls = ok.items.map((x) => ({ itemId: x.itemId, netRealisableValueMinor: r(100, 1200) }));
              must(rest('inventory_writedown_takeover', { asOf: ok.asOf, lines: ls, seen: q.seen, idempotencyKey: c.key() }), 'the way the refusal gives');
              log.push(`TAKEOVER(freight) ${ok.asOf} ${JSON.stringify(ls.map((x) => x.netRealisableValueMinor))}`);
              ok = N.procurement.landedCostAllocateConfirm(c.ctx, { voucherId: v.voucher.id, idempotencyKey: c.key() });
            }
            if (!ok.ok) { count(`freight ${ok.error}`); assert.notEqual(ok.error, 'old_write_downs_open'); } else { vouchers.push(v.voucher.id); count('freight'); }
            log.push(`${day} FREIGHT ${amount} ${ok.ok ? '' : ok.error}`);
          } else if (act === 3 && r(0, 1)) { const amt = r(-3000, 3000) || 5; c.byHand(amt, DAYS[r(0, 5)]); log.push(`HAND ${amt}`); count('by hand'); }
          else if (act === 4 && (olds.length + runs.length) > 0) {
            const list = olds.length > 0 && (r(0, 1) || runs.length === 0) ? olds.map((x) => x.id) : runs;
            const id = list[r(0, list.length - 1)];
            if (olds.some((x) => x.id === id)) olds.splice(olds.findIndex((x) => x.id === id), 1); else runs.splice(runs.indexOf(id), 1);
            const before = all(), rows = nActs();
            const out = must(rest('inventory_valuation_reverse', { runId: id, idempotencyKey: c.key() }), 'reverse');
            log.push(`BACK ${out.run?.asOf}`); count('reverse');
            assert.deepEqual(all(), before, 'a reversal moves no value and asks nothing'); assert.equal(nActs(), rows);
          } else if (act === 5) oldRun(i);
          else if (act === 6 && adjs.length > 0) {
            const a = adjs.pop();
            const out = N.inventory.inventoryAdjustReverse(c.ctx, { adjustmentId: a.id, reasonCodeId: reasonId, idempotencyKey: c.key() });
            count(out.ok ? 'adj back' : `adj back ${out.error}`); if (out.ok) { held[a.it][a.at] += a.s; log.push(`ADJ BACK ${a.s} i${a.it} p${a.at}`); }
          } else if (act === 7 && r(0, 2) === 0) {
            const m = r(0, 1) ? 'fifo' : 'weighted_average', from = DAYS[r(2, 5)];
            const out = N.inventory.inventoryValuationSetItemMethod(c.ctx, { itemId: c.goods[r(0, 1)], method: m, effectiveFrom: from, idempotencyKey: c.key() });
            log.push(`METHOD ${m} from ${from} ${out.ok ? '' : out.error}`); count(out.ok ? 'method' : `method ${out.error}`);
          } else if (act <= 11) {
            const itemId = c.goods[r(0, 1)], gone = r(0, 4) === 0, yes = r(0, 2) === 0, v = r(0, 1500);
            const place = r(0, 1) ? { locationId: places[r(0, 2)] } : {};
            const qty = !gone && place.locationId && r(0, 2) === 0 ? { qty: r(1, 30) } : {};
            const before = all(), rows = nActs();
            const input = gone ? { itemId, asOf, ...place, idempotencyKey: c.key() } : { itemId, asOf, netRealisableValueMinor: v, ...place, ...qty, ...(yes ? { allowIncrease: true } : {}), idempotencyKey: c.key() };
            const verb = gone ? 'inventory_writedown_release' : 'inventory_writedown_set';
            const out = rest(verb, input);
            count(`${gone ? 'release' : 'set'} ${out.ok ? 'ok' : out.error}`);
            log.push(`${gone ? 'RELEASE' : 'SET'} i${c.goods.indexOf(itemId)} ${asOf} ${place.locationId ? `p${places.indexOf(place.locationId)}` : 'item'} ${qty.qty ?? 'all'} ${gone ? '' : v} ${yes ? 'YES' : ''} ${out.ok ? '' : out.error}`);
            if (!out.ok) { assert.equal(nActs(), rows); if (out.error === 'old_write_downs_open') assert.ok(before[asOf].open.includes(itemId)); continue; }
            assert.deepEqual(rest(verb, input), out, 'replay'); assert.equal(nActs(), rows + 1);
            const after = all();
            assert.equal(after[asOf].v[itemId], out.valueRappen, 'the answer is the value');
            for (const d of Object.keys(before)) for (const id of c.goods) {
              if (id !== itemId || d < asOf) assert.equal(after[d].v[id], before[d].v[id], 'only this item, only from its day');
              else if (!gone && !yes) assert.ok((after[d].v[id] ?? 0) <= (before[d].v[id] ?? 0), `rose on ${d} without a yes`);
              if (gone) assert.ok(after[d].v[id] === undefined || after[d].v[id] >= 0);
            }
          } else if (act <= 13) {
            const given = r(0, 1) ? { netRealisableValues: { [c.goods[r(0, 1)]]: r(0, 1500) } } : {};
            const before = values(asOf);
            const d = draft(c, asOf, given);
            log.push(`DRAFT ${asOf} ${JSON.stringify(Object.values(given.netRealisableValues ?? {}))} ${d.ok ? d.run.deltaRappen : d.error}`);
            if (!d.ok) { count(`draft ${d.error}`); if (d.error === 'old_write_downs_open') assert.ok(before.open.length > 0); else { assert.equal(d.error, 'write_down_stands'); assert.ok(given.netRealisableValues); } continue; }
            assert.equal(before.open.length, 0);
            if (r(0, 3) === 0) continue;
            const p = must(c.tryPost(d.run.id), 'post');
            runs.push(d.run.id); count('run');
            assert.equal(p.run.deltaRappen, d.run.deltaRappen, 'the draft amount is the booked one');
            assert.equal(values(asOf).total, p.run.totalValueRappen, 'the value booked is the value read');
            const rep = c.report(asOf);
            const acc = rep.accounts.find((a) => a.accountId === c.acc('1200'));
            if (acc) assert.equal(acc.glBalanceRappen - acc.byHandRappen - 0, acc.glBalanceRappen - acc.byHandRappen);
            const chk = must(rest('inventory_valuation_booked_check', {}), 'check');
            assert.ok(!chk.runs.some((x) => x.runId === d.run.id), 'a run just booked is right');
          } else takeover(asOf, r(0, 2) === 0);
        }
        // The way out always leads to a booked year-end, and the ledger is then the stock value plus what stays beside it.
        const last = DAYS[r(4, 5)];
        for (let t = 0; t < 4 && takeover(last, false); t += 1);
        const d = must(draft(c, last), 'the last draft');
        const p = must(c.tryPost(d.run.id), 'the last post');
        const rep = c.report(last);
        const acc = rep.accounts.find((a) => a.accountId === c.acc('1200'));
        // What a person said stays beside the stock is named, never booked away (the rule of the run baseline).
        assert.ok(rep.status === 'balanced' || (acc.openEntries === 0 && acc.byHandRappen !== 0 && acc.deltaRappen === -acc.byHandRappen), JSON.stringify(rep).slice(0, 500));
        assert.equal(rep.openWriteDowns, undefined);
        if (acc) assert.equal(c.ledger(last), p.run.totalValueRappen + acc.byHandRappen, 'ledger');
        assert.equal(must(draft(c, last)).run.deltaRappen, 0, 'a second run books nothing');
        assert.equal(JSON.stringify(otherRows()), otherBefore, 'the other company');
        assert.equal(must(rest('inventory_valuation_preview', { asOf: END }, other)).totalValueMinor, 7000);
        count('books');
      } catch (e) { bad.push(`BOOK ${round}: ${e.message.slice(0, 900)}\n   ${log.join('\n   ')}`); }
    }
    oldStore.close(); first.store.close(); f.clean();
    console.log(method, JSON.stringify(n));
    for (const b of bad.slice(0, 6)) console.log(b);
    assert.equal(bad.length, 0, `${bad.length} of ${BOOKS} books`);
  });
}
