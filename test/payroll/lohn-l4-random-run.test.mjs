// @ts-nocheck
// Lohn L4: many random steps over runs, advances, claims, offsets, refunds, set-offs, undos, write-offs, reversals and
// changed settings (the advance account too), and after EVERY step the ledger is explained from outside the engine's own
// states: 1140 and 1141 per account and person, 2260, the bank, and each payment file. SYNTHETIC BY CONSTRUCTION.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAccount } from '../../dist/core/accounts/accounts.js';
import { isLiveNow } from '../../dist/core/ledger/reversalChain.js';
import { reverseEntry } from '../../dist/core/ledger/index.js';
import { listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { listPayrollNetPayRuns, payrollAdvancePost, payrollPayoutProfileSet } from '../../dist/core/payroll/payout.js';
import { settledWages } from '../../dist/core/payroll/settledWages.js';
import { IBAN_A2, IBAN_AMT } from './payout-support.mjs';
import { bal, book27, IBAN_A, must, pay, postEntry, set, setOff, settle, undoSetOff } from './lohn-l4-support.mjs';

const ACCOUNTS = ['1140', '1141'];
const two = (n) => String(n).padStart(2, '0');

function randomBook(seed) {
  let state = seed;
  const rnd = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const t = book27({ advances: true, claimOnly: 'post' });
  must(createAccount(t.ctx, { number: '1141', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'acc-1141' }));
  set(t, 'payroll.claim_set_off', 'same_person');
  must(payrollPayoutProfileSet(t.ctx, {
    employeeId: t.P, iban: IBAN_A, existenzminimumMinor: 30000, splitIban: IBAN_A2, splitShareBp: 3333,
    garnishment: { payeeName: 'Amt Muster', iban: IBAN_AMT, floorMinor: 40000 }, idempotencyKey: 'pp',
  }));
  return { t, rnd, int, pick, people: [t.P, t.Q] };
}

const rowsOf = (t, sql) => t.store.db.prepare(sql).all(t.workspaceId);
const numberOf = (t, id) => t.store.db.prepare('SELECT number FROM account WHERE id = ?').get(id).number;

/** What the rows say stands on each advance account, per claim and per person: the test's own reading of the tables. */
function explained(t, moved) {
  const live = (id) => isLiveNow(t.ctx, id);
  const claims = new Map(rowsOf(t, 'SELECT * FROM payroll_net_claims WHERE workspace_id = ?').map((c) => [c.id, { person: c.employee_id, on: { 1140: 0, 1141: 0 }, writtenOff: 0 }]));
  const moves = rowsOf(t, 'SELECT * FROM payroll_net_claim_moves WHERE workspace_id = ?');
  const undone = new Set(moves.map((m) => m.undoes_move_id).filter((id) => id !== null));
  for (const l of rowsOf(t, 'SELECT * FROM payroll_net_claim_lines WHERE workspace_id = ?')) if (live(l.run_entry_id)) claims.get(l.claim_id).on[numberOf(t, l.account_id)] -= l.net_minor;
  for (const m of moves) {
    if (m.kind === 'set_off_undo' || (m.kind === 'set_off' ? undone.has(m.id) : !live(m.entry_id))) continue;
    const c = claims.get(m.claim_id);
    const on = numberOf(t, m.account_id);
    c.on[on] += m.kind === 'refunded' ? m.amount_minor : -m.amount_minor;
    if (m.kind === 'set_off') claims.get(m.from_claim_id).on[on] += m.amount_minor;
    if (m.kind === 'written_off') c.writtenOff += m.amount_minor;
  }
  // A transfer between the two accounts booked by hand for a claim.
  for (const m of moved) if (live(m.entryId)) { claims.get(m.claimId).on[m.debit] += m.amountMinor; claims.get(m.claimId).on[m.credit] -= m.amountMinor; }
  const advances = new Map(rowsOf(t, 'SELECT a.*, (SELECT l.account_id FROM journal_line l WHERE l.entry_id = a.entry_id AND l.debit_minor > 0) AS acc FROM payroll_advances a WHERE a.workspace_id = ?')
    .map((a) => [a.id, { person: a.employee_id, on: numberOf(t, a.acc), left: live(a.entry_id) ? a.amount_minor : 0, paid: live(a.entry_id) ? a.amount_minor : 0 }]));
  for (const o of rowsOf(t, 'SELECT o.*, r.entry_id FROM payroll_advance_offsets o JOIN payroll_net_pay_runs r ON r.id = o.run_id WHERE o.workspace_id = ?')) if (live(o.entry_id)) advances.get(o.advance_id).left -= o.amount_minor;
  return { claims, advances: [...advances.values()] };
}

/** Every promise of the money path, read after a step. */
function check(t, files, by, moved, where) {
  const { claims, advances } = explained(t, moved);
  const cs = must(listPayrollNetClaims(t.ctx, {})).claims;
  const listed = must(listPayrollNetPayRuns(t.ctx, {}));
  for (const n of ACCOUNTS) {
    const rows = [...claims.values()].reduce((sum, c) => sum + c.on[n], 0) + advances.filter((a) => a.on === n).reduce((sum, a) => sum + a.left, 0);
    assert.equal(bal(t, n), rows, `${where}: ${n}`);
  }
  // The states a person reads add up to the ledger.
  const states = cs.reduce((n, c) => n + c.openMinor - c.owedMinor - c.excessWriteoffMinor, 0) + listed.advances.reduce((n, a) => n + a.openMinor - (a.overOffsetMinor ?? 0), 0);
  assert.equal(bal(t, '1140') + bal(t, '1141'), states, `${where}: the lists`);
  for (const c of cs) {
    assert.equal((c.owedWagePartMinor ?? 0) + (c.owedSetOffPartMinor ?? 0), c.owedMinor, `${where}: the wage part and the set-off part`);
    assert.equal(c.openMinor === 0 || c.owedMinor === 0, true);
    // Two accounts of one claim that stand against each other are named, always and only then.
    const { on } = claims.get(c.claimId);
    const said = (c.warnings ?? []).filter((w) => w.code === 'claim_accounts_apart').map((w) => w.accounts.map((a) => [a.accountNumber, a.balanceMinor]));
    assert.deepEqual(said, on['1140'] * on['1141'] < 0 ? [ACCOUNTS.map((n) => [n, on[n]])] : [], `${where}: accounts apart`);
  }
  // 2260: every standing run's wages, below zero included, and nothing else.
  const live = (id) => isLiveNow(t.ctx, id);
  const nets = (person) =>
    [...files.values()].filter((f) => live(f.entryId)).reduce((n, f) => n + f.nets.filter((x) => person === undefined || x.employeeId === person).reduce((m, x) => m + x.netMinor, 0), 0);
  assert.equal(bal(t, '2260'), nets(), `${where}: 2260`);
  // Each person's money, from the files as the bank reads them: paid out = wages + what stands on their claims and
  // advances + what was given up, less nothing. (Advances and refunds by hand are payments too.)
  for (const person of [t.P, t.Q]) {
    const paid =
      [...files.values()].filter((f) => live(f.entryId)).reduce((n, f) => n + (f.paid.get(person) ?? 0), 0) +
      advances.filter((a) => a.person === person).reduce((n, a) => n + a.paid, 0) +
      by.filter((h) => h.person === person && live(h.entryId)).reduce((n, h) => n + h.amountMinor, 0);
    const mine = [...claims.values()].filter((c) => c.person === person);
    const stands = mine.reduce((n, c) => n + c.on['1140'] + c.on['1141'] + c.writtenOff, 0) + advances.filter((a) => a.person === person).reduce((n, a) => n + a.left, 0);
    assert.equal(paid, nets(person) + stands, `${where}: the money of ${person}`);
  }
}

/** The transfers of a payment file per person: the bank's own reading of the XML. */
function readFile(t, answer) {
  const xml = Buffer.from(answer.xmlBase64, 'base64').toString();
  const minor = (s) => Math.round(Number(s) * 100);
  const amounts = [...xml.matchAll(/<InstdAmt[^>]*>([\d.]+)</g)].map((m) => minor(m[1]));
  const sum = amounts.reduce((n, x) => n + x, 0);
  assert.equal([...xml.matchAll(/<CtrlSum>([\d.]+)</g)].every((m) => minor(m[1]) === sum), true);
  const bank = t.store.db.prepare("SELECT SUM(l.credit_minor - l.debit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '1020'").get(answer.entryId).n;
  assert.equal(sum, bank, 'the file is what the entry takes from the bank');
  const paid = new Map();
  answer.run.transfers.forEach((x, i) => {
    assert.equal(x.amountMinor, amounts[i]);
    paid.set(x.employeeId, (paid.get(x.employeeId) ?? 0) + x.amountMinor);
  });
  return paid;
}

const did = {};
/** Everything, widely; and few months, taken back and run again on the other account. */
const WIDE = { months: 12, mix: ['run', 'run', 'run', 'run', 'run', 'reverse', 'reverse', 'reverse', 'advance', 'paidIn', 'paidIn', 'paidIn', 'refund', 'writeOff', 'setOff', 'setOff', 'setOff', 'setOff', 'setOff', 'undo', 'undo', 'setting', 'setting'] };
const AGAIN = { months: 4, mix: ['run', 'run', 'run', 'reverse', 'reverse', 'again', 'again', 'again', 'paidIn', 'refund', 'transfer', 'transfer', 'setting'] };

function walk(seed, steps, { months, mix }) {
  const { t, rnd, int, pick, people } = randomBook(seed);
  // Books hold reversals dated before their entry (from before fix-reverse-early, or by this setting): the walk takes any day.
  set(t, 'ledger.reverse_before_entry', 'allow');
  if (mix === AGAIN.mix) set(t, 'payroll.claim_offset', 'by_run');
  const files = new Map();
  const by = [];
  const entries = [];
  const moved = [];
  let capped = false;
  const hand = (number, person, amountMinor, date, key) => {
    // Above zero: the business pays the person; below zero: the person pays back.
    const n = Math.abs(amountMinor);
    const out = amountMinor > 0;
    const { entryId } = must(postEntry(t.ctx, { date, description: 'Von Hand', source: 'manual', idempotencyKey: key, lines: [{ account: t.acc(number), [out ? 'debit' : 'credit']: n }, { account: t.acc('1020'), [out ? 'credit' : 'debit']: n }] }));
    by.push({ person, amountMinor, entryId });
    entries.push(entryId);
    return entryId;
  };
  /** The account a claim stands on, on the side asked, with how much. */
  const standsOn = (claimId, sign) => {
    const { on, writtenOff } = explained(t, moved).claims.get(claimId);
    return ACCOUNTS.map((n) => [n, on[n] * sign]).filter(([, n]) => n > 0 && (sign > 0 || writtenOff === 0))[0];
  };
  const OPS = {
    /** A month taken back is run again with the same list, half the time after the advance account moved. */
    again(key) {
      const back = [...files.values()].filter((f) => !isLiveNow(t.ctx, f.entryId));
      if (back.length === 0) return undefined;
      const f = pick(back);
      if (rnd() < 0.5) set(t, 'payroll.advance_account', pick(ACCOUNTS));
      return OPS.run(key, f.month, f.lines);
    },
    run(key, oldMonth, oldLines) {
      const lines = oldLines ?? people.filter(() => rnd() < 0.8).map((employeeId) => ({ employeeId, netMinor: pick([-12000, -8000, -3000, 2000, 5000, 35005, 60000, 100000]) }));
      if (lines.length === 0) return undefined;
      const month = oldMonth ?? `2027-${two(int(1, months))}`;
      const again = rnd() < 0.2 ? { supplementary: true, overrideReason: 'Nachzahlung' } : {};
      const wasSettled = new Set(settledWages(t.ctx, { runMonth: month }).map((w) => w.employeeId));
      const look = pay(t, month, lines, `${key}-look`, { ...again, confirm: false });
      const r = pay(t, month, lines, key, again);
      assert.equal(look.ok || !r.ok, true, 'what the preview refuses is refused');
      if (!r.ok) return r;
      // A list that settles nobody's wage is a claim-only run: it records the nets below zero.
      const claimOnly = r.runId === undefined;
      if (claimOnly) assert.equal(lines.every((l) => l.netMinor < 0), true);
      const nets = claimOnly ? lines.filter((l) => l.netMinor < 0) : lines;
      assert.equal(nets.some((l) => wasSettled.has(l.employeeId)), false, 'nobody is paid a month twice');
      if (claimOnly) files.set(r.entryId, { entryId: r.entryId, month, lines, nets, paid: new Map() });
      else {
        if (r.xmlBase64 === undefined) did.noFile = (did.noFile ?? 0) + 1;
        const paid = r.xmlBase64 === undefined ? new Map(assert.deepEqual([r.run.transfers, r.run.fileTotalMinor, r.painFileId], [[], 0, null])) : readFile(t, r);
        files.set(r.entryId, { entryId: r.entryId, month, lines, nets, paid });
        const lineOn = t.store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, d, c');
        const shown = look.preview.posting.map((l) => ({ number: l.accountNumber ?? '1020', d: l.debitMinor ?? 0, c: l.creditMinor ?? 0 })).filter((l) => l.d + l.c > 0);
        const order = (a, b) => a.number.localeCompare(b.number) || a.d - b.d || a.c - b.c;
        assert.deepEqual(lineOn.all(r.entryId).sort(order), shown.sort(order), 'the entry is the preview');
        for (const p of r.run.persons) {
          if (p.employeeId === t.P && capped) assert.equal(p.netMinor - p.advanceOffsetMinor - (p.claimOffsetMinor ?? 0) >= Math.min(30000, p.netMinor), true, 'the Existenzminimum stays');
          did.offset = (did.offset ?? 0) + (p.claimOffsetMinor > 0 ? 1 : 0);
          did.refundByRun = (did.refundByRun ?? 0) + (p.refundMinor > 0 ? 1 : 0);
          did.advanceOffset = (did.advanceOffset ?? 0) + (p.advanceOffsetMinor > 0 ? 1 : 0);
        }
      }
      const count = rowsOf(t, 'SELECT id FROM journal_entry WHERE workspace_id = ?').length;
      assert.deepEqual(pay(t, month, lines, key, again).entryId, r.entryId, 'the same call again answers the same entry');
      assert.equal(rowsOf(t, 'SELECT id FROM journal_entry WHERE workspace_id = ?').length, count);
      entries.push(r.entryId);
      return r;
    },
    advance(key, day) {
      const r = payrollAdvancePost(t.ctx, { employeeId: pick(people), amountMinor: pick([4000, 9000, 20000]), date: day, bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: key });
      if (r.ok) entries.push(r.entryId);
      return r;
    },
    reverse(key, day) {
      if (entries.length === 0) return undefined;
      const r = reverseEntry(t.ctx, { entryId: pick(entries), date: day, idempotencyKey: key });
      if (r.ok) entries.push(r.reversalId);
      return r;
    },
    paidIn(key, day) {
      const c = pick(must(listPayrollNetClaims(t.ctx, { openOnly: true })).claims);
      if (c === undefined) return undefined;
      const [number, stands] = standsOn(c.claimId, 1);
      const amountMinor = pick([1, 2]) === 1 ? Math.min(c.openMinor, stands) : Math.ceil(Math.min(c.openMinor, stands) / 2);
      return must(settle(t, { claimId: c.claimId, kind: 'paid_in', amountMinor, entryId: hand(number, c.employeeId, -amountMinor, day, `${key}-e`), payerConfirmed: true, reason: 'x', idempotencyKey: key }));
    },
    refund(key, day) {
      const c = pick(must(listPayrollNetClaims(t.ctx, {})).claims.filter((x) => x.owedMinor > 0));
      const on = c === undefined ? undefined : standsOn(c.claimId, -1);
      if (on === undefined) return undefined;
      const amountMinor = Math.min(c.owedMinor, on[1]);
      return must(settle(t, { claimId: c.claimId, kind: 'refunded', amountMinor, entryId: hand(on[0], c.employeeId, amountMinor, day, `${key}-e`), payerConfirmed: true, reason: 'x', idempotencyKey: key }));
    },
    writeOff(key, day) {
      const c = pick(must(listPayrollNetClaims(t.ctx, { openOnly: true })).claims);
      if (c === undefined || rnd() < 0.6) return undefined;
      const [number, stands] = standsOn(c.claimId, 1);
      const r = must(settle(t, { claimId: c.claimId, kind: 'written_off', amountMinor: Math.min(c.openMinor, stands), date: day, reason: 'x', idempotencyKey: key }));
      assert.equal(r.posting[1].accountNumber, number);
      entries.push(r.entryId);
      return r;
    },
    setOff(key, day) {
      const cs = must(listPayrollNetClaims(t.ctx, {})).claims;
      const pairs = cs.filter((c) => c.openMinor > 0).flatMap((open) => cs.filter((c) => (c.owedSetOffPartMinor ?? 0) > 0 && c.employeeId === open.employeeId).map((owed) => [open, owed]));
      if (pairs.length === 0) return undefined;
      const [open, owed] = pick(pairs);
      return setOff(t, open.claimId, owed.claimId, Math.min(open.openMinor, owed.owedSetOffPartMinor), pick([day, '2027-12-15', '2027-12-15']), key);
    },
    undo(key) {
      const all = must(listPayrollNetClaims(t.ctx, {})).claims.flatMap((c) => c.moves.filter((m) => m.kind === 'set_off' && m.stands).map((m) => [c, m]));
      if (all.length === 0) return undefined;
      const [c, m] = pick(all);
      return undoSetOff(t, c.claimId, m.moveId, m.amountMinor, '2027-12-15', key);
    },
    transfer(key, day) {
      const said = must(listPayrollNetClaims(t.ctx, {})).claims.flatMap((c) => (c.warnings ?? []).filter((w) => w.code === 'claim_accounts_apart').map((w) => [c, w]));
      if (said.length === 0) return undefined;
      const [c, { transfer: x, rfReference }] = pick(said);
      const { entryId } = must(postEntry(t.ctx, { date: day, ref: rfReference, description: 'Umbuchung', source: 'manual', idempotencyKey: key, lines: [{ account: t.acc(x.debitAccountNumber), debit: x.amountMinor }, { account: t.acc(x.creditAccountNumber), credit: x.amountMinor }] }));
      moved.push({ claimId: c.claimId, debit: x.debitAccountNumber, credit: x.creditAccountNumber, amountMinor: x.amountMinor, entryId });
      entries.push(entryId);
      return { ok: true };
    },
    setting() {
      const [key, value] = pick([
        ['payroll.advance_account', '1140'], ['payroll.advance_account', '1141'], ['payroll.claim_offset', 'by_run'], ['payroll.claim_offset', 'by_run'], ['payroll.claim_offset', 'none'],
        ['payroll.claim_overpaid', 'pay_with_next_run'], ['payroll.claim_overpaid', 'hold'], ['payroll.offset_cap', 'existenzminimum'], ['payroll.offset_cap', 'none'],
      ]);
      set(t, key, value);
      if (key === 'payroll.offset_cap') capped = value === 'existenzminimum';
      return { ok: true };
    },
  };
  const trail = [];
  for (let i = 1; i <= steps; i += 1) {
    const op = pick(mix);
    const r = (op === 'run' ? OPS.run(`k${i}`) : OPS[op](`k${i}`, `2027-${two(int(1, 12))}-${two(int(1, 14))}`));
    if (r === undefined) continue;
    trail.push(`${op}:${r.ok ? 'ok' : r.error}`);
    if (r.ok) did[op] = (did[op] ?? 0) + 1;
    check(t, files, by, moved, `seed ${seed} step ${i} after ${trail.join(' ')}`);
  }
  t.store.close();
}

test('random steps: after each one 1140, 1141, 2260, the bank, the files and each person\'s money are explained', () => {
  const seeds = Number(process.env.TILL_L4_SEEDS ?? 24); // more by hand; the default runs in seconds
  for (let seed = 1; seed <= seeds; seed += 1) {
    walk(seed * 7919, 60, WIDE);
    if (seed % 2 === 0) walk(seed * 104729, 60, AGAIN);
  }
  const few = Object.entries({ run: 200, advance: 30, reverse: 80, paidIn: 60, refund: 5, writeOff: 10, setOff: 4, undo: 3, offset: 20, advanceOffset: 20, refundByRun: 3, setting: 60, noFile: 3, transfer: 2, again: 10 }).filter(([k, n]) => (did[k] ?? 0) < n);
  if (process.env.TILL_L4_SEEDS !== undefined) console.log(JSON.stringify(did));
  assert.deepEqual(few, [], `many of each: ${JSON.stringify(did)}`);
});
