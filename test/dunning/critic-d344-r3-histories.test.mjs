/**
 * Independent critic of D344 part 2, round 3: random histories of invoices, payments, credit notes, agreements, amounts
 * held back, changed proposals, issues, mails, posted letters, fee reversals, locked months and merges.
 *
 * After every act: the list ties to 1100. At every issue: letter total = payment part = open item, and the entry on 1100
 * = the fees the letters ask for. At the end of every day: what the list says of that day stays so for ever.
 * SYNTHETIC BY CONSTRUCTION. A failure names its seed: SEED=<n> node --test <this file>.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [
  { daysOverdue: 5, feeMinor: FEE },
  { daysOverdue: 12, feeMinor: 3000, minIntervalDays: 4, showInterest: true },
  { daysOverdue: 20, feeMinor: 4000, minIntervalDays: 4, showInterest: true },
];
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function history(seed, steps, seen) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const w = book();
  w.policy(LEVELS);
  if (r() < 0.5) w.set('dunning.allow_level_skip', true);
  if (r() < 0.5) w.set('dunning.held_back', 'leave_out');
  if (r() < 0.3) w.set('dunning.interest_after_extension', 'original_day');
  let day = '2026-06-10';
  const customers = ['A', 'B', 'C'].map((c) => w.customer(c));
  const docs = customers.flatMap((c) => [w.invoice(c), w.invoice(c, { netMinor: 33300, dueDate: '2026-05-28' })]);
  const payments = [];
  const held = [];
  const mailed = [];
  let mailing = null;
  w.deps.emailRelay = {
    send: (m) => {
      if (r() < 0.2) return { ok: false, reason: 'test' };
      mailed.push([mailing, m.to]);
      return { ok: true, messageId: `m${mailed.length}` };
    },
  };
  const db = w.store.db;
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const open = (d) => w.item(d);
  const runs = (status) => all('SELECT id FROM dunning_run WHERE workspace_id = ? AND status = ?', w.workspaceId, status).map((x) => x.id);
  const log = [];
  const did = (name, res) => {
    log.push(`${day} ${name} ${res.ok ? 'ok' : res.error}`);
    if (res.ok) seen[name] = (seen[name] ?? 0) + 1;
    return res;
  };
  const ledger = () => all('SELECT e.id, l.id AS line, l.account_id, l.base_debit_minor AS d, l.base_credit_minor AS c, e.date FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id ORDER BY l.id').map((x) => JSON.stringify(x));
  const days = new Map();
  const said = (asOf) => JSON.stringify(must(w.call('list_open_items', { asOf })).items.filter((i) => i.kind === 'document').map((i) => [i.documentId, i.dueDate, i.dueExtended, i.heldBackMinor, i.dunningFeeMinor, i.openMinor, i.daysOverdue]).sort());

  const acts = {
    pay() {
      const d = pick(docs);
      const i = open(d);
      if (i === undefined || i.openMinor - i.dunningFeeMinor - i.creditedOpenMinor <= 0) return;
      const max = i.openMinor - i.dunningFeeMinor - i.creditedOpenMinor;
      const amount = r() < 0.4 ? max : Math.max(1, Math.floor(max * r()));
      const res = did('pay', w.act('record_payment', { direction: 'incoming', date: day, amountMinor: amount, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: i.customerId, allocations: [{ documentId: d, amountMinor: amount }], intent: 'post_payment' }));
      if (res.ok) payments.push(res.paymentId ?? res.payment.id);
    },
    payFee() {
      const f = all('SELECT i.id, i.debtor_id AS c, i.fee_minor AS f FROM dunning_item i WHERE i.workspace_id = ? AND i.fee_booked = 1', w.workspaceId);
      if (f.length === 0) return;
      const x = pick(f);
      const res = did('payFee', w.act('record_payment', { direction: 'incoming', date: day, amountMinor: x.f, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: x.c, allocations: [{ targetKind: 'dunning_fee', targetId: x.id, amountMinor: x.f }], intent: 'post_payment' }));
      if (res.ok) payments.push(res.paymentId ?? res.payment.id);
    },
    unpay() {
      if (payments.length > 0) did('unpay', w.act('reverse_payment', { paymentId: pick(payments), reason: 'Falsch', intent: 'reverse_payment' }));
    },
    credit() {
      const cn = w.act('create_credit_note', { fromInvoiceId: pick(docs), mode: 'partial', amountMinor: 1000 * (1 + Math.floor(r() * 20)) });
      if (cn.ok) did('credit', w.act('issue_credit_note', { creditNoteId: cn.document.id }));
    },
    extend() {
      did('extend', w.act('extend_invoice_due_date', { documentId: pick(docs), newDueDate: addDays(day, Math.floor(r() * 14) - 4), ...(r() < 0.3 ? { interestDay: pick(['new_day', 'original_day']) } : {}) }));
    },
    shorten() {
      did('shorten', w.act('extend_invoice_due_date', { documentId: pick(docs), takeBack: true }));
    },
    hold() {
      const d = pick(docs);
      const i = open(d);
      if (i === undefined) return;
      const res = did('hold', w.act('record_held_back', { documentId: d, amountMinor: Math.max(1, Math.floor(i.openMinor * (r() < 0.5 ? 1 : r()))), reasonCode: 'quality' }));
      if (res.ok) held.push(res.heldBack.heldBackId);
    },
    settle() {
      if (held.length > 0) did('settle', w.act('settle_held_back', { heldBackId: pick(held), outcome: pick(['paid', 'credited', 'written_off', 'accepted']) }));
    },
    propose() {
      did('propose', w.act('propose_dunning_run', r() < 0.2 ? { asOf: addDays(day, -Math.floor(r() * 5)) } : {}));
    },
    edit() {
      const x = pick(runs('proposed').flatMap((id) => all('SELECT run_id, document_id, debtor_id FROM dunning_item WHERE run_id = ?', id)).concat([null]));
      if (x === null) return;
      const what = pick(['level', 'fee', 'text']);
      const input = what === 'text' ? { debtorId: x.debtor_id, letterText: 'Wir haben telefoniert.' } : what === 'level' ? { documentId: x.document_id, level: 1 + Math.floor(r() * 3) } : { documentId: x.document_id, feeMinor: Math.floor(r() * 3000) };
      did(`edit_${what}`, w.act('dunning_run_edit', { runId: x.run_id, ...input }));
    },
    out() {
      const id = pick([...runs('proposed'), null]);
      if (id !== null) did('out', w.act('dunning_run_exclude', { runId: id, documentId: pick(docs), ...(r() < 0.5 ? { putBack: true } : {}) }));
    },
    issue() {
      const id = pick([...runs('proposed'), null]);
      if (id === null) return;
      const before = new Map(must(w.call('list_open_items')).items.filter((i) => i.kind === 'document' && i.creditedDocumentId === null).map((i) => [i.documentId, i]));
      const said = new Map(all('SELECT document_id AS d, overdue_minor AS o FROM dunning_item WHERE run_id = ?', id).map((x) => [x.d, x.o]));
      const res = did('issue', w.act('issue_dunning_run', { runId: id, confirmed: true }));
      if (!res.ok) return;
      const items = all('SELECT * FROM dunning_item WHERE run_id = ?', id);
      const entry = res.feeEntryId === null ? 0 : all("SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '1100'", res.feeEntryId)[0].n;
      assert.equal(entry, items.reduce((n, i) => n + i.demanded_fee_minor, 0), 'the entry on 1100 is what the letters ask for');
      for (const c of new Set(items.map((i) => i.debtor_id))) {
        const { pdf } = must(w.call('get_dunning_pdf', { runId: id, debtorId: c }));
        for (const i of items.filter((x) => x.debtor_id === c)) {
          const was = before.get(i.document_id);
          const now = open(i.document_id);
          const part = pdf.qrParts.find((p) => p.documentId === i.document_id);
          assert.equal(part.amountMinor, i.overdue_minor + i.demanded_fee_minor, 'payment part = letter');
          seen.shown = (seen.shown ?? 0) + 1;
          // The open item is a claim net of its credit notes.
          const asked = i.overdue_minor + i.demanded_fee_minor;
          // Both as on develop: the letter asks for the invoice before its own credit notes, and never for more than the
          // proposal said (a payment reversed between the two is asked for by the next letter).
          const full = now.openMinor;
          if (asked === full - now.creditedOpenMinor || asked === full) seen.whole = (seen.whole ?? 0) + 1;
          else assert.ok(asked < full && i.overdue_minor === said.get(i.document_id), `letter ${asked}, open item ${full} (credited ${now.creditedOpenMinor}, before ${was.openMinor})`);
          assert.equal(i.due_date, now.dueDate, 'the letter names the day agreed now');
          const others = all("SELECT i.level FROM dunning_item i JOIN dunning_run r ON r.id = i.run_id WHERE i.document_id = ? AND r.status <> 'proposed' AND i.taken_back_on IS NULL AND i.run_id <> ?", i.document_id, id).map((x) => x.level);
          assert.ok(others.every((l) => l < i.level), 'a level never comes twice');
          const at = Math.max(0, ...others);
          const chose = all("SELECT new_value AS v FROM dunning_run_edit WHERE run_id = ? AND document_id = ? AND kind = 'level' ORDER BY seq DESC LIMIT 1", id, i.document_id)[0]?.v;
          assert.ok(i.level === at + 1 || chose === String(i.level), `a gap nobody chose: ${at} to ${i.level}`);
        }
      }
    },
    recover() {
      const id = pick([...runs('issued'), ...runs('sent'), null]);
      if (id !== null) did('recover', w.act('issue_dunning_run', { runId: id, confirmed: true }));
    },
    send() {
      const id = pick([...runs('issued'), null]);
      if (id === null) return;
      mailing = id;
      const from = mailed.length;
      const waiting = new Set(all('SELECT id FROM dunning_item WHERE run_id = ? AND sent_at IS NULL', id).map((x) => x.id));
      did('send', w.act('send_dunning_run', { runId: id, confirmed: true }));
      const agreed = new Map(must(w.call('list_open_items')).items.map((i) => [i.documentId, i.dueDate]));
      if (mailed.length > from) {
        for (const i of all('SELECT * FROM dunning_item WHERE run_id = ? AND sent_at IS NOT NULL', id).filter((x) => waiting.has(x.id))) {
          assert.ok(agreed.has(i.document_id) && agreed.get(i.document_id) <= i.due_date, 'a held letter was mailed');
        }
      }
      for (const [run, to] of mailed) assert.equal(mailed.filter(([a, b]) => a === run && b === to).length, 1, 'mailed twice');
    },
    post() {
      const id = pick([...runs('issued'), null]);
      if (id !== null) did('post', w.act('mark_dunning_letter_posted', { runId: id, debtorId: pick(customers), postedOn: addDays(day, -Math.floor(r() * 4)), ...(r() < 0.7 ? { reason: 'Von Hand' } : {}) }));
    },
    reverse() {
      const id = pick([...runs('issued'), ...runs('sent'), null]);
      if (id !== null && r() < 0.5) did('reverse', w.act('dunning_fee_reverse', { runId: id }));
    },
    lock() {
      const period = day.slice(0, 7);
      if (r() < 0.3) did('lock', w.act('lock_period', { period, kind: 'soft' }));
      else did('unlock', w.act('unlock_period', { period, reason: 'Test' }));
    },
    tomorrow() {
      days.set(day, said(day));
      day = addDays(day, 1 + Math.floor(r() * 4));
      w.at(day);
    },
  };
  const names = Object.keys(acts).concat(['propose', 'issue', 'issue', 'send', 'send', 'tomorrow', 'tomorrow', 'extend', 'propose']);
  try {
    for (let n = 0; n < steps; n += 1) {
      const before = ledger();
      const name = pick(names);
      acts[name]();
      const after = new Set(ledger());
      assert.ok(before.every((l) => after.has(l)), `${name} changed a posted line`);
      w.ties(day);
    }
    for (const [d, what] of days) assert.equal(said(d), what, `the list as of ${d} changed`);
    seen.takenBack = (seen.takenBack ?? 0) + all('SELECT COUNT(*) AS n FROM dunning_item WHERE taken_back_on IS NOT NULL')[0].n;
  } catch (e) {
    e.message = `seed ${seed}: ${e.message}\n${log.slice(-25).join('\n')}`;
    throw e;
  } finally {
    w.store.close();
  }
}

test('random histories: the letter, the payment part, the entry and the open item agree, and yesterday stays as it was', () => {
  const seen = {};
  const failed = [];
  const only = process.env.SEED === undefined ? null : Number(process.env.SEED);
  for (let seed = only ?? Number(process.env.FROM ?? 1); seed <= (only ?? Number(process.env.SEEDS ?? 25)); seed += 1) {
    try {
      history(seed, 90, seen);
    } catch (e) {
      failed.push(e.message);
    }
  }
  if (process.env.SHOW !== undefined) console.log(JSON.stringify(seen), failed.map((f) => f.split('\n').slice(0, 2).join(' | ')).join('\n'));
  assert.deepEqual(failed.slice(0, 2), []);
  if (only === null) for (const act of ['issue', 'send', 'edit_level', 'edit_fee', 'out', 'extend', 'hold', 'reverse', 'takenBack', 'shown']) assert.ok(seen[act] > 0, `never happened: ${act}`);
});
