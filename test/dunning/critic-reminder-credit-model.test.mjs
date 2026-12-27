/**
 * Non-author critic of US-A15.34: a model kept beside the book, and random histories driven through the verbs.
 *
 * The model knows only what a person did: invoice amounts, credit notes standing, payments standing, fees booked. It
 * never reads the engine's open items. After every issue the letter, its QR codes and the run must say the model's
 * figures, no line may ask less than the invoice's own rest, and account 1100 must hold what the letters ask in all.
 * Invented from scratch; every party and figure is synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import { rasterizePdfOps, decode } from '../fixtures/qr-decode.mjs';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const DIST = process.env.TILL_CRITIC_DIST ?? new URL('../../dist', import.meta.url).pathname;
const load = (p) => import(pathToFileURL(resolve(DIST, p)).href);
const { getAction } = await load('api/registry.js');
const { SqliteStore } = await load('core/store/sqlite-store.js');
const { sequenceIdGen } = await load('core/ids.js');
const SEEDS = Number(process.env.TILL_CRITIC_SEEDS ?? 24);

function rng(seed) {
  let s = seed * 2654435761 + 1;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) | 0;
    let t = s ^ (s >>> 13);
    t = Math.imul(t, 3266489917);
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
}

function letterOf(pdf) {
  const bytes = Buffer.from(pdf.base64, 'base64').toString('latin1');
  const parts = bytes.split('stream\n').slice(1).filter((_, i) => i % 2 === 0).map((s) => s.slice(0, s.indexOf('\nendstream')));
  const text = [...parts[0].matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1')).join(' ');
  const qr = parts.slice(1).map((content) => {
    const box = /1 1 1 rg (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+) re f/.exec(content);
    if (box === null) return null;
    const cm = /([\d.]+) 0 0 -([\d.]+) (-?[\d.]+) (-?[\d.]+) cm/.exec(content);
    const lines = decode(rasterizePdfOps(content, { xPt: Number(box[1]), yPt: Number(box[2]), sizePt: Number(box[3]), moduleSizePt: Number(cm[1]) })).text.split(/\r?\n/);
    return Math.round(Number(lines[18]) * 100);
  });
  return { text, qr };
}
const money = (m) => `CHF ${String(Math.floor(m / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${String(m % 100).padStart(2, '0')}`;

function history(seed) {
  const rand = rng(seed);
  const pick = (n) => Math.floor(rand() * n);
  let now = '2026-03-02T09:00:00.000Z';
  let n = 0;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock, location: ':memory:' });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name: `Kritik ${seed}`, idempotencyKey: 'ws' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const raw = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `c${(n += 1)}`, ...input });
  const must = (verb, input) => {
    const r = raw(verb, input);
    assert.equal(r.ok, true, `seed ${seed} ${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  must('vat_seed_defaults');
  must('set_creditor_profile', { creditorName: 'Prüfstand Muster AG', address: { street: 'Versuchsweg', buildingNo: '4', zip: '9999', town: 'Testikon', country: 'CH' }, iban: 'CH9300762011623852957' });
  const kunde = must('create_contact', { partyRole: 'customer', name: 'Erfunden & Co', email: 'post@example.test', address: { street: 'Scheingasse', houseNo: '2', zip: '9998', city: 'Nirgendwil', country: 'CH' } }).contact.id;
  const setFee = (fee) => must('set_dunning_config', {
    levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 5, minIntervalDays: 3, bookFee: fee > 0, feeMinor: fee, feeIncomeAccountId: fee > 0 ? acc('3600') : null, interestBp: 500, deadlineDays: 10, showInterest: rand() < 0.5 })),
  });
  setFee(pick(2) * 1500);

  const inv = [];
  for (let i = 0; i < 1 + pick(3); i += 1) {
    const gross = 5000 + pick(200) * 505;
    const id = must('create_document', { type: 'invoice', contactId: kunde, currency: 'CHF', dueDate: '2026-04-01', lines: [{ description: 'Leistung', unitPriceMinor: gross }] }).document.id;
    must('issue_invoice', { invoiceId: id });
    inv.push({ id, gross, credits: [], payments: [], fees: [] });
  }
  const own = (v) => v.gross - v.credits.reduce((s, c) => s + c.minor, 0) - v.payments.reduce((s, p) => s + p.minor, 0);
  const feeOpen = (v) => v.fees.reduce((s, f) => s + (f.paid ? 0 : f.minor), 0);
  const day = (add) => (now = new Date(Date.parse(now) + add * 86400000).toISOString());
  const acts = {
    credit(v) {
      const max = own(v);
      if (max < 200) return;
      const minor = rand() < 0.2 ? max : 100 + pick(max - 100);
      const made = raw('create_credit_note', { fromInvoiceId: v.id, mode: 'partial', amountMinor: minor });
      if (!made.ok) return;
      const id = made.creditNoteId ?? made.document.id;
      must('issue_credit_note', { creditNoteId: id });
      v.credits.push({ id, minor });
    },
    uncredit(v) {
      const c = v.credits.at(-1);
      if (c === undefined) return;
      if (raw('transition_document', { documentId: c.id, to: 'cancelled' }).ok) v.credits.pop();
    },
    pay(v) {
      const max = own(v);
      if (max < 200) return;
      const minor = 100 + pick(max - 100);
      const r = raw('record_payment', { direction: 'incoming', date: now.slice(0, 10), amountMinor: minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: kunde, intent: 'post_payment', allocations: [{ documentId: v.id, amountMinor: minor }] });
      assert.equal(r.ok, true, `seed ${seed} pay ${minor} of ${max}: ${JSON.stringify(r)}`);
      v.payments.push({ id: r.paymentId ?? r.payment.id, minor });
    },
    unpay(v) {
      const p = v.payments.at(-1);
      if (p === undefined) return;
      must('reverse_payment', { intent: 'reverse_payment', paymentId: p.id });
      v.payments.pop();
    },
    payFee(v) {
      const f = v.fees.find((x) => !x.paid);
      if (f === undefined) return;
      must('record_payment', { direction: 'incoming', date: now.slice(0, 10), amountMinor: f.minor, bankAccountId: acc('1020'), counterpartyKind: 'customer', counterpartyId: kunde, intent: 'post_payment', allocations: [{ dunningItemId: f.id, amountMinor: f.minor }] });
      f.paid = true;
    },
    fee: () => setFee(pick(3) * 750),
  };
  const some = (k) => {
    for (let i = 0; i < k; i += 1) acts[['credit', 'credit', 'uncredit', 'pay', 'unpay', 'payFee', 'fee'][pick(7)]](inv[pick(inv.length)]);
  };
  const balance = () => store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '1100' AND e.status = 'posted'").get(workspaceId).n;

  const seen = { issued: 0, up: 0, down: 0, fees: 0 };
  now = '2026-04-08T09:00:00.000Z';
  const letters = [];
  for (let round = 0; round < 3; round += 1) {
    some(pick(4));
    const draft = must('propose_dunning_run', {});
    if (draft.runId === null) { day(4); continue; }
    const proposed = new Map(draft.items.map((i) => [i.documentId, i.overdueMinor]));
    some(pick(4));
    const before = new Map(inv.map((v) => [v.id, { own: own(v), fees: feeOpen(v) }]));
    const res = raw('issue_dunning_run', { runId: draft.runId, confirmed: true });
    const expected = [...proposed.keys()].filter((id) => before.get(id).own > 0);
    if (expected.length === 0) {
      assert.equal(res.error, 'nothing_to_issue', `seed ${seed}`);
      must('discard_dunning_run', { runId: draft.runId });
      day(4);
      continue;
    }
    assert.equal(res.ok, true, `seed ${seed} issue: ${JSON.stringify(res)}`);
    const { items } = getAction('get_dunning_run').run(deps, { workspaceId, runId: draft.runId });
    assert.deepEqual(items.map((i) => i.documentId).sort(), expected.sort(), `seed ${seed} who is named`);
    let total = 0;
    const { pdf } = getAction('get_dunning_pdf').run(deps, { workspaceId, runId: draft.runId, debtorId: kunde });
    const l = letterOf(pdf);
    for (const i of items) {
      const b = before.get(i.documentId);
      const v = inv.find((x) => x.id === i.documentId);
      assert.deepEqual([i.principalMinor, i.overdueMinor], [b.own, b.own + b.fees], `seed ${seed} round ${round} the line`);
      assert.ok(i.principalMinor > 0 && i.overdueMinor >= i.principalMinor);
      const said = b.fees > 0 ? `offen ${money(b.own)}, zzgl. bereits verrechnete Mahngebühren ${money(b.fees)} ` : `offen ${money(b.own)} `;
      assert.ok(l.text.includes(`Rechnung ${i.number}, `) && l.text.includes(said), `seed ${seed}: «${said}» in ${l.text}`);
      total += i.overdueMinor + i.demandedFeeMinor;
      if (i.demandedFeeMinor > 0) v.fees.push({ id: i.id, minor: i.demandedFeeMinor, paid: false });
      seen.issued += 1;
      if (i.overdueMinor > proposed.get(i.documentId)) seen.up += 1;
      if (i.overdueMinor < proposed.get(i.documentId)) seen.down += 1;
      if (b.fees > 0) seen.fees += 1;
    }
    assert.ok(l.text.includes(`Total offener Betrag: ${money(total)}`), `seed ${seed} total ${money(total)} in ${l.text}`);
    assert.deepEqual([...l.qr].sort((a, b) => a - b), items.map((i) => i.overdueMinor + i.demandedFeeMinor).sort((a, b) => a - b), `seed ${seed} the QR codes`);
    assert.equal(balance(), inv.reduce((s, v) => s + own(v) + feeOpen(v), 0), `seed ${seed} account 1100`);
    if (inv.every((v) => items.some((i) => i.documentId === v.id) || own(v) + feeOpen(v) === 0)) assert.equal(balance(), total, `seed ${seed}: the letter asks what 1100 holds`);
    letters.push([draft.runId, pdf.base64]);
    day(4);
  }
  some(3);
  for (const [runId, bytes] of letters) assert.equal(getAction('get_dunning_pdf').run(deps, { workspaceId, runId, debtorId: kunde }).pdf.base64, bytes, `seed ${seed} a reprint`);
  store.close();
  return seen;
}

test('random histories of credit notes, payments and fees: every issued letter asks what the model says is owed', () => {
  const sum = { issued: 0, up: 0, down: 0, fees: 0 };
  const failed = [];
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    try {
      const s = history(seed);
      for (const k of Object.keys(sum)) sum[k] += s[k];
    } catch (e) {
      failed.push(`${seed}: ${String(e.message).slice(0, 500)}`);
    }
  }
  if (process.env.TILL_CRITIC_PRINT) console.log(JSON.stringify(sum), 'failed', failed.length, failed.slice(0, 3).join('\n'));
  assert.deepEqual(failed, []);
  assert.ok(sum.issued > 0 && sum.up > 0 && sum.down > 0 && sum.fees > 0, `the histories cover every direction: ${JSON.stringify(sum)}`);
});
