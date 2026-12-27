// @ts-nocheck
/**
 * Critic probe, round 5 (join of US-A14.26 and US-A14.28): a random walk in which invoices are cancelled, payments are taken
 * off, used again and reversed, over several days and two currencies. After every step the list of EVERY day walked is held
 * against 1100, and each payment's parts against the standing rows. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './refund-world.mjs';

const SEEDS = (process.env.CRITIC_SEEDS ?? '1,2,3,4').split(',').map(Number);
const STEPS = Number(process.env.CRITIC_STEPS ?? 70);
const DAYS = ['2026-12-01', '2026-12-05', '2026-12-08', '2026-12-12', '2026-12-16', '2026-12-31'];
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function walk(seed, fx) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const int = (a, b) => a + Math.floor(r() * (b - a + 1));
  const w = world(`j${seed}${fx}`);
  const { db, workspaceId: ws } = w;
  w.setNow('2026-12-01');
  if (fx) for (const [asOf, rate] of [['2026-12-01', '0.95'], ['2026-12-05', '0.97'], ['2026-12-12', '0.95']]) w.c('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'probe' });
  const head = w.kunde;
  const branch = w.customer('Filiale Nord AG');
  w.c('contacts_set_head_office', { contactId: branch, headOfficeId: head, headOfficePays: true });
  const did = {};
  const count = (k) => (did[k] = (did[k] ?? 0) + 1);
  const doc = (id) => db.prepare('SELECT * FROM document WHERE id = ?').get(id);
  const invoices = () => db.prepare("SELECT id, contact_id, currency, total_minor, status FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid").all(ws);
  const rows = () => db.prepare('SELECT a.*, p.status AS p_status FROM payment_allocation a JOIN payment p ON p.id = a.payment_id WHERE a.workspace_id = ? ORDER BY a.rowid').all(ws);
  const face = (a) => a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor;
  const standing = () => { const all = rows(); const off = new Set(all.map((a) => a.releases_allocation_id)); return all.filter((a) => a.releases_allocation_id === null && !off.has(a.id)); };
  const openOf = (id) => doc(id).total_minor - standing().filter((a) => a.target_id === id && a.p_status === 'posted').reduce((n, a) => n + face(a), 0);
  const payments = () => db.prepare('SELECT * FROM payment WHERE workspace_id = ? ORDER BY rowid').all(ws);
  const freeOf = (p) => p.amount_minor - standing().filter((a) => a.payment_id === p.id && doc(a.target_id).status !== 'cancelled').reduce((n, a) => n + a.payment_amount_minor, 0);

  const check = (what) => {
    for (const asOf of DAYS) {
      const list = w.read('list_open_items', { asOf });
      if (!fx) assert.equal(list.reconciliationDifferenceMinor, 0, `${what}: ${asOf} list against 1100`);
      else assert.ok(Math.abs(list.reconciliationDifferenceMinor) <= Math.max(2, payments().length), `${what}: ${asOf} off by ${list.reconciliationDifferenceMinor}`);
    }
    const list = w.read('list_open_items', { asOf: '2026-12-31' });
    for (const p of payments()) {
      const free = freeOf(p);
      const got = w.read('get_payment', { paymentId: p.id }).payment;
      assert.ok(free >= 0, `${what}: ${p.id} spent more than it holds`);
      assert.equal(got.onAccountMinor, free, `${what}: get_payment on account`);
      const parked = list.items.filter((i) => i.kind === 'on_account' && i.paymentId === p.id).reduce((n, i) => n - i.openMinor, 0);
      assert.equal(parked, p.status === 'posted' ? free : 0, `${what}: the list's parked money of ${p.id}`);
    }
    const stands = invoices().filter((i) => i.status !== 'cancelled');
    for (const i of stands) assert.equal(list.items.filter((x) => x.kind === 'document' && x.documentId === i.id).reduce((n, x) => n + x.openMinor, 0), openOf(i.id), `${what}: open of ${i.id}`);
    // VAT: exactly the invoices that stand.
    const base = db.prepare("SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '2200'").get(ws).n;
    const wantVat = stands.reduce((n, i) => n + doc(i.id).tax_minor, 0);
    if (did.skonto === undefined) assert.equal(base, wantVat, `${what}: output VAT`);
  };

  for (let step = 0; step < STEPS; step += 1) {
    const today = DAYS[Math.min(4, Math.floor((5 * step) / STEPS))];
    w.setNow(today);
    const u = r();
    let what = `seed ${seed}${fx ? ' fx' : ''} step ${step}`;
    if (u < 0.2 || step < 4) {
      const id = w.c('create_document', { type: 'invoice', contactId: pick([head, branch]), currency: fx && r() < 0.6 ? 'EUR' : 'CHF', dueDate: '2026-12-20', lines: [{ description: 'Arbeit', unitPriceMinor: int(1000, 50000), taxCode: 'UST81' }] }).document.id;
      w.c('issue_invoice', { invoiceId: id });
      count('invoice');
    } else if (u < 0.4) {
      const cur = pick(fx ? ['EUR', 'CHF'] : ['CHF']);
      const mine = invoices().filter((i) => i.status !== 'cancelled' && i.currency === cur && openOf(i.id) > 0).slice(0, int(0, 3));
      const allocations = mine.map((i) => ({ documentId: i.id, amountMinor: r() < 0.5 ? openOf(i.id) : int(1, openOf(i.id)) }));
      const cash = allocations.reduce((n, a) => n + a.amountMinor, 0);
      const res = w.raw('record_payment', { direction: 'incoming', date: pick(DAYS.filter((d) => d <= today)), amountMinor: cash + (cash === 0 || r() < 0.4 ? int(1, 20000) : 0), currency: cur, bankAccountId: w.acc('1020'), counterpartyId: head, allocations, intent: 'post_payment' });
      count(res.ok ? 'pay' : `no pay ${res.error}`);
      what += ' pay';
    } else if (u < 0.6) {
      const free = payments().filter((p) => p.status === 'posted' && freeOf(p) > 0);
      const p = free.length ? pick(free) : null;
      const to = p === null ? [] : invoices().filter((i) => i.status !== 'cancelled' && i.currency === p.currency && openOf(i.id) > 0);
      if (to.length === 0) continue;
      const i = pick(to);
      const n = Math.min(freeOf(p), openOf(i.id));
      const over = w.raw('allocate_payment', { paymentId: p.id, allocations: [{ documentId: i.id, amountMinor: freeOf(p) + 1 }], intent: 'allocate_payment' });
      assert.equal(over.ok, false, `${what}: one Rappen more than is free`);
      const res = w.raw('allocate_payment', { paymentId: p.id, allocations: [{ documentId: i.id, amountMinor: r() < 0.6 ? n : int(1, n) }], intent: 'allocate_payment' });
      count(res.ok ? 'assign' : `no assign ${res.error}`);
      what += ' assign';
    } else if (u < 0.78) {
      const all = rows();
      if (all.length === 0) continue;
      const a = pick(all);
      const res = w.raw('release_payment_allocation', { allocationId: a.id, intent: 'release_allocation' });
      if (doc(a.target_id).status === 'cancelled') assert.equal(res.ok, false, `${what}: released from a cancelled invoice`);
      count(res.ok ? 'release' : `no release ${res.why ?? res.error}`);
      what += ' release';
    } else if (u < 0.92) {
      const live = invoices().filter((i) => i.status !== 'cancelled');
      if (live.length === 0) continue;
      const res = w.raw('transition_document', { documentId: pick(live).id, to: 'cancelled' });
      count(res.ok ? 'cancel' : `no cancel ${res.error}`);
      what += ' cancel';
    } else {
      const p = pick([...payments(), null]);
      if (p === null) continue;
      const res = w.raw('reverse_payment', { paymentId: p.id, date: today, intent: 'reverse_payment' });
      count(res.ok ? 'reverse' : `no reverse ${res.error}`);
      what += ' reverse';
    }
    check(what);
  }
  return did;
}

for (const fx of [false, true]) for (const seed of SEEDS) test(`cancel, release, use again, seed ${seed}${fx ? ', two currencies' : ''}`, (t) => t.diagnostic(JSON.stringify(walk(seed, fx))));
