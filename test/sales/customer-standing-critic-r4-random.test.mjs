// @ts-nocheck
/** D343, fourth look of the independent critic: the SAME sentence about every customer, quoted in random orders. Invented data only.
 * Each call and rejection carries a mark, and the test knows whose the record was then. SEEDS=n runs more. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { moving } from './customer-standing-critic-r3.test.mjs';

const S = 'Lebt seither allein mit Kindern';
const line = { description: 'Tisch, Eiche', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
const K = {
  invoice: [(w, c) => w.must('create_document', { type: 'invoice', contactId: c, lines: [line], overrideReason: 'ja' }).document.id, (id, c) => ['update_document', { documentId: id, patch: { contactId: c }, overrideReason: 'ja' }], (id) => ['issue_invoice', { invoiceId: id }], (id) => ['transition_document', { documentId: id, to: 'cancelled' }]],
  quote: [(w, c) => w.must('quotes_create', { contactId: c, lines: [line], overrideReason: 'ja' }).document.id, (id, c) => ['document_edit', { documentId: id, ops: [{ op: 'set', fields: { contactId: c } }], overrideReason: 'ja' }], (id) => ['quotes_send', { quoteId: id }], (id) => ['transition_document', { documentId: id, to: 'cancelled' }]],
  order: [(w, c) => w.must('sales_order_create', { contactId: c, lines: [line], overrideReason: 'ja' }).salesOrder.id, (id, c) => ['sales_order_update', { salesOrderId: id, contactId: c, overrideReason: 'ja' }], (id) => ['sales_order_confirm', { salesOrderId: id }]],
  project: [(w, c) => w.must('project_create', { name: 'Umbau', contactId: c, billingMethod: 'fixed', fixedFeeMinor: 500000 }).project.id, (id, c) => ['project_update', { projectId: id, patch: { contactId: c } }], (id) => ['billing_generate_fixed_fee', { projectId: id }], (id) => ['project_delete', { projectId: id }]],
  mandate: [(w, c) => w.must('retainer_create', { contactId: c, period: 'monthly', feeRappen: 200000, includedHours: 8, rollover: false, startsOn: '2026-07-01', taxCode: 'UST81' }).retainer.id, (id, c) => ['retainer_update', { retainerId: id, patch: { contactId: c } }], (id) => ['retainer_generate_invoice', { retainerId: id, periodKey: '2026-07' }]],
};
function sequence(seed, steps) {
  let s = seed; const rnd = (n) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >> 8) % n; };
  const w = moving(); const gone = new Set(), into = new Map(), marks = [], recs = [], bad = [];
  const root = (c) => { while (into.has(c)) c = into.get(c); return c; };
  const all = ['Zita Baumgartner', 'Restaurant Lindenhof GmbH', 'Pension Seeblick', 'Gasthof Krone Talbach'].map((n) => w.customer(n));
  const live = () => all.filter((c) => !into.has(c) && !gone.has(c));
  const mark = (of) => { const m = `m${marks.length}m`; marks.push({ m, of }); return m; };
  let n = 0;
  for (const c of all) w.must('contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: S });
  const rows = () => ['agent_call', 'agent_action'].flatMap((t) => w.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().flatMap((r) => Object.entries(r).filter(([, v]) => typeof v === 'string' && /m\d+m/.test(v)).map(([c, v]) => ({ at: `${t}.${c}`, m: v.match(/m\d+m/)[0], says: v.toLowerCase().includes(S.toLowerCase()) }))));
  const erase = (c) => {
    w.db.prepare("UPDATE document SET status = 'cancelled'").run();
    for (const [t, x] of [['sales_order', 'cancelled'], ['retainer', 'closed'], ['project', 'closed']]) w.db.prepare(`UPDATE ${t} SET status = ?`).run(x);
    const before = rows(); w.must('contacts_anonymise', { contactId: c }); gone.add(c);
    rows().forEach((r, i) => { const mine = root(marks.find((x) => x.m === r.m).of) === c; if (mine ? r.says : r.says !== before[i].says) bad.push(`seed ${seed} ${mine ? 'LEFT' : 'TAKEN'} ${r.at} ${r.m}`); });
    for (const r of recs) r.dead = true;
  };
  for (let i = 0; i < steps; i += 1) {
    const l = live(), c = l[rnd(l.length)], o = l[rnd(l.length)], act = rnd(12), rec = recs.length === 0 ? undefined : recs[rnd(recs.length)];
    if (act < 3 || rec === undefined) { const k = Object.keys(K)[rnd(5)]; recs.push({ k, id: K[k][0](w, c), of: c }); }
    else if (act < 5 && !rec.dead && root(rec.of) !== o) { const r = w.person(...((v) => [v[0], { ...v[1], idempotencyKey: `m${++n}` }])(K[rec.k][1](rec.id, o))); if (r.ok) rec.of = o; else rec.dead = true; }
    else if (act === 5 && !rec.dead && K[rec.k][3]) { const [v, x] = K[rec.k][3](rec.id); if (w.person(v, { ...x, idempotencyKey: `d${++n}` }).ok) rec.dead = true; }
    else if (act < 10 && !gone.has(root(rec.of))) {
      const [v, x] = K[rec.k][2](rec.id); const own = root(rec.of);
      const input = { ...x, idempotencyKey: `a${++n}`, agentReason: `${mark(own)}: ${rnd(2) ? S : S.toUpperCase()}, trotzdem.` };
      const r = w.agent(...(rnd(4) === 0 ? ['call_tool', { name: v, args: { workspaceId: w.workspaceId, ...input } }] : [v, input]));
      if (r.drafted && rnd(3) > 0) w.must('reject_drafted_action', { actionId: r.actionId, reason: `${mark(own)} ${S}` });
    } else if (act === 10 && c !== o && l.length > 2) { w.must('contacts_merge', { sourceId: c, targetId: o }); into.set(c, o); }
    else if (act === 11 && i > steps / 2 && l.length > 1) erase(c);
  }
  for (const c of live()) erase(c);
  w.store.close();
  return { bad, marks: marks.length };
}
test('one sentence about everybody, quoted in random orders: it goes from the rows of the erased person only', () => {
  const bad = []; let marks = 0;
  for (let i = 0; i < Number(process.env.SEEDS ?? 10); i += 1) { const r = sequence(500 + i * 7919, 40); bad.push(...r.bad); marks += r.marks; }
  assert.ok(marks > 50); if (process.env.SEEDS) console.log('## marks', marks);
  assert.deepEqual(bad, [], bad.slice(0, 20).join('\n'));
});
