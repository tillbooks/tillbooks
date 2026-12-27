// @ts-nocheck
/**
 * Critic probe (D344 part 1): a random walk over every payment act through the registry verbs. After every step the book is
 * judged on rows: balanced and append-only journal, open items against 1100, each payment's parts, each invoice's open amount
 * against a model kept here, idempotent on rows, and the neighbour's book untouched. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { world, must } from './refund-world.mjs';

const SEEDS = (process.env.CRITIC_SEEDS ?? '1,2,3,4,5,6').split(',').map(Number);
const STEPS = Number(process.env.CRITIC_STEPS ?? 90);
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const hash = (rows) => createHash('sha1').update(JSON.stringify(rows)).digest('hex');

export function walk(seed, steps, { fx = true, log } = {}) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const w = world(`m${seed}`);
  const db = w.db;
  const ws = w.workspaceId;
  const other = world(`n${seed}`, w);
  const oi = other.invoice(other.kunde, 50000);
  other.receive(other.kunde, 20000, { allocations: [{ documentId: oi, amountMinor: 20000 }] });
  const TABLES = ['payment', 'payment_allocation', 'journal_entry', 'document'];
  const neighbour = () => hash(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} WHERE workspace_id = ?`).all(other.workspaceId)));
  const theirs = neighbour();
  w.setNow('2026-12-01');
  for (const [d, rate] of [['2026-12-01', '0.9512'], ['2026-12-10', '0.9512'], ['2026-12-11', '0.9733'], ['2026-12-14', '0.9512']])
    w.c('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf: d, source: 'manual', method: 'daily', provenance: 'probe' });
  const H = w.kunde;
  const B = w.customer('Filiale Nord AG');
  const X = w.customer('Fremd AG');
  const contacts = [H, B, X];
  let relation = false;
  // fees
  w.c('set_dunning_config', { levels: [{ level: 1, daysOverdue: 5, feeMinor: 2000, bookFee: true, feeIncomeAccountId: w.acc('3200') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }] });

  const inv = new Map(); // id -> {contact, cur, total, settled:Map(allocKey->n), credited, date}
  const pays = new Map(); // id -> {dir, cur, amount, party, live: Map(allocId->{target,n,cash}), reversed}
  const fees = new Map();
  const count = {};
  const did = (k) => (count[k] = (count[k] ?? 0) + 1);
  const docRow = (id) => db.prepare('SELECT * FROM document WHERE id = ?').get(id);
  const live = (p) => p.status === 'posted';
  const settledOf = (id) => [...pays.values()].filter((p) => !p.reversed).reduce((n, p) => n + [...p.live.values()].filter((a) => a.target === id).reduce((m, a) => m + a.n, 0), 0);
  const openOf = (id) => inv.get(id).total - settledOf(id);
  const rowsN = () => TABLES.map((t) => db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE workspace_id = ?`).get(ws).n).join();
  let kn = 0;
  /** Each act twice under one key: the second writes nothing and answers the same. */
  const act = (verb, input) => {
    const idempotencyKey = `w${seed}-${(kn += 1)}`;
    const a = w.raw(verb, { ...input, idempotencyKey });
    const n = rowsN();
    const b = w.raw(verb, { ...input, idempotencyKey });
    if (process.env.CRITIC_LOG) console.error(verb, JSON.stringify(input), JSON.stringify(a).slice(0, 260));
    if (a.ok) assert.deepEqual(b, a, `${verb} replays`);
    assert.equal(rowsN(), n, `${verb} replay writes rows`);
    return a;
  };
  const learn = (paymentId, dir, cur, amount, party) => {
    const p = pays.get(paymentId) ?? { dir, cur, amount, party, live: new Map(), reversed: false };
    pays.set(paymentId, p);
    return p;
  };
  const readRows = (paymentId) => db.prepare('SELECT * FROM payment_allocation WHERE payment_id = ? ORDER BY rowid').all(paymentId);

  let entrySnap = 0;
  let entryHash = hash([]);
  let lineSnap = 0;
  let lineHash = hash([]);
  let allocSnap = 0;
  let allocHash = hash([]);
  let lastDrift = 0;
  let mayDrift = false;
  // One payment in a foreign currency over several part-paid invoices rounds each invoice's Rappen by itself, the entry once:
  // one Rappen between the open items and 1100, none when it settles one invoice. Develop does the same (seed 4 step 86 there, without D344).
  let mayRound = 0;
  const check = (what) => {
    // journal: balanced, append-only
    const bad = db.prepare('SELECT e.id FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id WHERE e.workspace_id = ? GROUP BY e.id HAVING SUM(l.base_debit_minor) <> SUM(l.base_credit_minor)').all(ws);
    assert.deepEqual(bad, [], what);
    const snap = (sql, upto) => db.prepare(sql).all(ws, upto);
    const E = 'SELECT id, date, source, description, created_at FROM journal_entry WHERE workspace_id = ? AND rowid <= ? ORDER BY rowid';
    const L = 'SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.rowid <= ? ORDER BY l.rowid';
    const A = 'SELECT * FROM payment_allocation WHERE workspace_id = ? AND rowid <= ? ORDER BY rowid';
    assert.equal(hash(snap(E, entrySnap)), entryHash, `${what}: an old entry changed`);
    assert.equal(hash(snap(L, lineSnap)), lineHash, `${what}: an old line changed`);
    assert.equal(hash(snap(A, allocSnap)), allocHash, `${what}: an old allocation changed`);
    const max = (t) => db.prepare(`SELECT COALESCE(MAX(rowid),0) n FROM ${t}`).get().n;
    [entrySnap, lineSnap, allocSnap] = [max('journal_entry'), max('journal_line'), max('payment_allocation')];
    [entryHash, lineHash, allocHash] = [hash(snap(E, entrySnap)), hash(snap(L, lineSnap)), hash(snap(A, allocSnap))];
    // open items tie to 1100
    const oi = w.read('list_open_items', {});
    // As on develop, assigning a parked foreign credit to an invoice of another rate books no difference. Known there; what must
    // hold here is that no OTHER act moves the distance, a release least of all.
    const drift = oi.reconciliationDifferenceMinor;
    if (!mayDrift) assert.ok(Math.abs(drift - lastDrift) <= mayRound, `${what}: 1100 moved from ${lastDrift} to ${drift}`);
    lastDrift = drift;
    mayDrift = false;
    mayRound = 0;
    // each payment's parts, from rows and from get_payment, against the model
    for (const [id, p] of pays) {
      const rows = readRows(id);
      const cash = rows.reduce((n, a) => n + a.payment_amount_minor, 0);
      const modelCash = [...p.live.values()].reduce((n, a) => n + a.cash, 0);
      assert.equal(cash, modelCash, `${what}: ${id} cash`);
      assert.ok(cash >= 0 && cash <= p.amount, `${what}: ${id} parked ${p.amount - cash}`);
      const got = w.read('get_payment', { paymentId: id }).payment;
      assert.equal(got.allocations.reduce((n, a) => n + a.paymentAmountMinor, 0) + got.onAccountMinor, p.amount, `${what}: parts`);
      assert.deepEqual(got.allocations.map((a) => a.id).sort(), [...p.live.keys()].sort(), `${what}: standing`);
      assert.equal(got.allocations.length + 2 * got.releasedAllocations.length, rows.length, `${what}: rows named once`);
    }
    // each invoice
    for (const [id, i] of inv) {
      const s = settledOf(id);
      const sum = db.prepare("SELECT COALESCE(SUM(a.amount_minor+a.skonto_minor+a.skonto_vat_minor+a.writeoff_minor+a.fee_minor),0) n FROM payment_allocation a JOIN payment p ON p.id=a.payment_id WHERE a.target_id = ? AND p.status='posted'").get(id).n;
      assert.equal(sum, s, `${what}: ${i.type} settled`);
      const st = docRow(id).status;
      if (i.type === 'invoice') {
        const cover = [...inv.entries()].filter(([, c]) => c.type === 'credit_note' && c.of === id).reduce((n, [cid, c]) => n + Math.max(0, c.total - settledOf(cid)), 0);
        const want = s <= 0 ? ['issued', 'sent'] : s + cover >= i.total ? ['settled'] : ['partially_paid'];
        assert.ok(want.includes(st), `${what}: status ${st}, wants ${want} (${s}/${i.total}, cover ${cover})`);
      }
    }
    // the parked credit per customer, in each currency
    for (const c of contacts) {
      const bal = w.read('customer_balance', { customerId: c });
      const want = {};
      for (const p of pays.values()) if (!p.reversed && p.party === c) {
        const rest = p.amount - [...p.live.values()].reduce((n, a) => n + a.cash, 0);
        if (rest !== 0) want[p.cur] = (want[p.cur] ?? 0) + (p.dir === 'incoming' ? rest : -rest);
      }
      const got = {};
      for (const it of bal.items ?? []) if (it.kind === 'on_account' || it.type === 'on_account') got[it.currency] = (got[it.currency] ?? 0) - it.openMinor;
      for (const cur of new Set([...Object.keys(want), ...Object.keys(got)])) assert.equal(got[cur] ?? 0, want[cur] ?? 0, `${what}: parked of ${c} in ${cur}`);
    }
    assert.equal(neighbour(), theirs, `${what}: the neighbour's book moved`);
  };

  const newInvoice = () => {
    const contact = pick(contacts);
    const cur = fx && r() < 0.35 ? 'EUR' : 'CHF';
    const net = int(3000, 90000);
    const id = w.c('create_document', { type: 'invoice', contactId: contact, currency: cur, dueDate: '2026-12-08', lines: [{ description: 'Arbeit', unitPriceMinor: net, taxCode: pick(['UST81', 'UST26', 'none']) }] }).document.id;
    w.c('issue_invoice', { invoiceId: id });
    inv.set(id, { type: 'invoice', contact, cur, total: docRow(id).total_minor });
    did('invoice');
    return id;
  };
  const refusals = {};
  const no = (what, res) => { const k = `${what}:${res.error}${res.why ? `/${res.why}` : ''}`; refusals[k] = (refusals[k] ?? 0) + 1; };
  const credit = (id) => [...inv.values()].filter((c) => c.type === 'credit_note' && c.of === id).length;

  for (let i = 0; i < 5; i += 1) newInvoice();
  check('start');
  for (let step = 0; step < steps; step += 1) {
    const u = r();
    const today = ['2026-12-10', '2026-12-11', '2026-12-14'][Math.min(2, Math.floor((3 * step) / steps))];
    w.setNow(today);
    const what = `seed ${seed} step ${step}`;
    if (u < 0.12) newInvoice();
    else if (u < 0.42) {
      // record: one payer, one to three open invoices, extras
      const payer = pick(contacts);
      const cur = fx && r() < 0.35 ? 'EUR' : 'CHF';
      const mine = [...inv.entries()].filter(([id, i]) => i.type === 'invoice' && i.cur === cur && openOf(id) > 0 && (i.contact === payer || r() < 0.3)).sort(() => r() - 0.5).slice(0, int(0, 3));
      const allocations = [];
      let cash = 0;
      for (const [id] of mine) {
        const open = openOf(id);
        const part = r() < 0.5 ? open : int(1, open);
        const a = { documentId: id, amountMinor: part };
        const mode = r();
        if (mode < 0.12 && part > 200) { a.amountMinor = part - int(1, Math.min(100, part - 1)); a.writeOffMinor = part - a.amountMinor; }
        else if (mode < 0.24 && part > 200) { a.feeMinor = int(1, 50); a.amountMinor = part - a.feeMinor; }
        else if (mode < 0.4 && part > 500) { a.skontoMinor = Math.floor(part * 0.02); a.amountMinor = part - Math.ceil(a.skontoMinor * 1.09); }
        allocations.push(a);
        cash += a.amountMinor;
      }
      for (const [id, f] of fees) if (cur === 'CHF' && f.contact === payer && settledOf(id) === 0 && r() < 0.4) { allocations.push({ dunningItemId: id, amountMinor: f.total }); cash += f.total; }
      const amount = cash + (r() < 0.4 || cash === 0 ? int(1, 30000) : 0);
      const res = act('record_payment', { direction: 'incoming', date: today, amountMinor: amount, currency: cur, bankAccountId: w.acc('1020'), counterpartyId: payer, allocations, intent: 'post_payment' });
      const foreignParty = mine.some(([, i]) => i.contact !== payer && !(relation && payer === H && i.contact === B));
      if (res.ok) {
        assert.equal(foreignParty, false, `${what}: a stranger's invoice was settled`);
        if (mine.some(([, i]) => i.contact !== payer)) did('head_office');
        const p = learn(res.paymentId, 'incoming', cur, amount, payer);
        for (const a of readRows(res.paymentId)) p.live.set(a.id, { target: a.target_id, n: a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor, cash: a.payment_amount_minor });
        did('record');
        mayRound = cur === 'CHF' || allocations.length < 2 ? 0 : 1;
        for (const a of allocations) for (const k of ['skontoMinor', 'writeOffMinor', 'feeMinor', 'dunningItemId']) if (a[k]) did(k);
      } else { if (foreignParty) assert.equal(res.error, 'allocation_counterparty_mismatch', what); no('record', res); }
    } else if (u < 0.62) {
      // release a random stored row, standing or not
      const all = db.prepare('SELECT id, payment_id, releases_allocation_id AS rel FROM payment_allocation WHERE workspace_id = ? ORDER BY rowid').all(ws);
      if (all.length === 0) continue;
      const a = pick(all);
      const p = pays.get(a.payment_id);
      const standing = p.live.has(a.id) && !p.reversed;
      const said = w.read('get_payment', { paymentId: a.payment_id }).payment.allocations.find((x) => x.id === a.id)?.notReleasable;
      const entries = db.prepare('SELECT COUNT(*) n FROM journal_entry WHERE workspace_id = ?').get(ws).n;
      const res = act('release_payment_allocation', { allocationId: a.id, intent: 'release_allocation' });
      assert.equal(db.prepare('SELECT COUNT(*) n FROM journal_entry WHERE workspace_id = ?').get(ws).n, entries, `${what}: a release posts`);
      if (standing) assert.equal(res.ok, said === null, `${what}: get_payment said ${JSON.stringify(said)}, the act ${JSON.stringify(res).slice(0, 200)}`);
      if (res.ok) {
        assert.ok(standing, `${what}: released what did not stand`);
        p.live.delete(a.id);
        did('release');
        const again = w.raw('release_payment_allocation', { allocationId: a.id, intent: 'release_allocation' });
        assert.equal(again.error, 'already_released');
      } else no('release', res);
    } else if (u < 0.8) {
      // assign parked money
      const parked = [...pays.entries()].filter(([, p]) => !p.reversed && p.dir === 'incoming' && p.amount > [...p.live.values()].reduce((n, a) => n + a.cash, 0));
      if (parked.length === 0) continue;
      const [pid, p] = pick(parked);
      const rest = p.amount - [...p.live.values()].reduce((n, a) => n + a.cash, 0);
      const t = [...inv.entries()].filter(([id, i]) => i.type === 'invoice' && i.cur === p.cur && openOf(id) > 0);
      if (t.length === 0) continue;
      const [id, i] = pick(t);
      const n = r() < 0.5 ? Math.min(rest, openOf(id)) : int(1, Math.min(rest, openOf(id)));
      const before = new Set(readRows(pid).map((a) => a.id));
      const res = act('allocate_payment', { paymentId: pid, allocations: [{ documentId: id, amountMinor: n }], intent: 'allocate_payment' });
      const allowed = i.contact === p.party || (relation && p.party === H && i.contact === B);
      if (res.ok) {
        assert.ok(allowed, `${what}: a stranger's invoice from parked money`);
        for (const a of readRows(pid)) if (!before.has(a.id)) p.live.set(a.id, { target: a.target_id, n: a.amount_minor, cash: a.payment_amount_minor });
        did('allocate');
        mayDrift = p.cur !== 'CHF';
      } else no('allocate', res);
    } else if (u < 0.88) {
      const [pid, p] = pick([...pays.entries()].concat([[null, null]]));
      if (pid === null) continue;
      const res = act('reverse_payment', { paymentId: pid, date: today, intent: 'reverse_payment' });
      if (res.ok) { assert.equal(p.reversed, false); p.reversed = true; did('reverse'); mayDrift = p.cur !== 'CHF'; } else no('reverse', res);
    } else if (u < 0.93) {
      const t = [...inv.entries()].filter(([id, i]) => i.type === 'invoice' && credit(id) === 0);
      if (t.length === 0) continue;
      const [id, i] = pick(t);
      const made = w.raw('create_credit_note', { fromInvoiceId: id, mode: 'full' });
      if (!made.ok) { no('credit', made); continue; }
      const cid = made.creditNoteId ?? made.document.id;
      const iss = w.raw('issue_credit_note', { creditNoteId: cid });
      if (!iss.ok) { no('credit_issue', iss); w.raw('delete_draft', { documentId: cid }); continue; }
      inv.set(cid, { type: 'credit_note', of: id, contact: i.contact, cur: i.cur, total: docRow(cid).total_minor });
      did('credit_note');
    } else if (u < 0.97) {
      // refund, on the credit note, for no more than was paid on the invoice
      const t = [...inv.entries()].filter(([id, c]) => c.type === 'credit_note' && c.total > settledOf(id) && settledOf(c.of) > 0);
      if (t.length === 0) continue;
      const [id, c] = pick(t);
      const n = Math.min(c.total - settledOf(id), settledOf(c.of), int(1, c.total));
      const res = act('record_payment', { direction: 'outgoing', date: today, amountMinor: n, currency: c.cur, bankAccountId: w.acc('1020'), counterpartyId: c.contact, allocations: [{ documentId: id, amountMinor: n }], intent: 'post_payment' });
      if (res.ok) { const p = learn(res.paymentId, 'outgoing', c.cur, n, c.contact); for (const a of readRows(res.paymentId)) p.live.set(a.id, { target: a.target_id, n: a.amount_minor, cash: a.payment_amount_minor }); did('refund'); } else no('refund', res);
    } else if (u < 0.985) {
      relation = !relation;
      w.c('contacts_set_head_office', { contactId: B, headOfficeId: H, headOfficePays: relation });
      did('relation');
    } else {
      w.setNow('2026-12-14');
      const run = w.raw('propose_dunning_run', {});
      if (!run.ok) { no('dunning', run); continue; }
      const iss = w.raw('issue_dunning_run', { runId: run.runId, confirmed: true });
      if (!iss.ok) { no('dunning_issue', iss); continue; }
      for (const it of iss.items ?? []) if (it.feeMinor > 0) { fees.set(it.id, { contact: it.debtorId, total: it.feeMinor }); did('fee'); }
    }
    check(what);
  }
  if (log) log(JSON.stringify({ seed, count, refusals }));
  return { count, refusals, w };
}

for (const seed of SEEDS) test(`random walk, seed ${seed}`, (t) => { walk(seed, STEPS, { fx: process.env.CRITIC_FX !== '0', log: (s) => t.diagnostic(s) }); });
