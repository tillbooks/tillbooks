/**
 * US-A07.34, the guard table of the VAT area, first version: every event after posting against every method and every change, with the
 * Ziffer, base and tax the LAW TEXT of the stories asks for (`matrix-cases.mjs`). Where today's engine answers something else the cell is
 * a `todo` that names its story: it is counted, it does not fail, and the build of that story takes the mark off. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { VAT_RETURN_REVISION } from '../../../dist/core/vat/keptReturnSchema.js';
import { book, must } from '../velowerk-world.mjs';
import { CELLS, CHANGES, EVENTS, OWED_COLUMNS, OWED_EVENTS, OWED_MAX, WORLDS } from './matrix-cases.mjs';

const rate = (day) => (day < '2024' ? 0.077 : 0.081);
const activities = (rep, trade) => ({
  saldoRates: [{ rateBp: rep }, { rateBp: trade }],
  saldoActivities: [{ activityId: 'rep', name: 'Reparatur', rateBp: rep, accounts: ['3200', '3800', '3805'] }, { activityId: 'trade', name: 'Handel', rateBp: trade, accounts: ['3400'] }],
});
const one = (rateBp) => ({ saldoRates: [{ rateBp }] });
/** The approval before and after the change, per world. */
const APPROVALS = {
  'saldo, one activity': { none: [one(620)], approval: [one(620), one(530)], 'saldo to effektiv': [one(620)], 'rate 2024': [one(590), one(620)] },
  'saldo, two activities': { none: [activities(530, 210)], approval: [activities(530, 210), activities(370, 210)], 'saldo to effektiv': [activities(530, 210)], 'rate 2024': [activities(510, 200), activities(530, 210)] },
};

/** A fresh in-memory book in the state of the day before the first booking, with the change already recorded. */
function open(name, change) {
  const { first } = CHANGES[change];
  const flat = name.startsWith('saldo');
  const w = book({ created: `${first.slice(0, 4)}-01-02T08:00:00.000Z`, at: `${first}T08:00:00.000Z`, method: 'none' });
  const set = (more) => w.do('vat_configure', { timing: 'soll', registered: true, ...more });
  const [before, after] = APPROVALS[name]?.[change] ?? [];
  if (flat) set({ method: 'saldo', asOf: first, ...before });
  else if (name === 'effektiv') set({ method: 'effektiv' });
  w.sales();
  w.vendor = w.do('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG' }).contact.id;
  w.turn = () => {
    if (change === 'approval') set({ method: 'saldo', saldoGrant: { validFrom: '2026-07-01' }, asOf: '2026-07-01', ...after });
    if (change === 'rate 2024' && flat) set({ method: 'saldo', saldoGrant: { validFrom: '2024-01-01' }, asOf: '2024-01-01', ...after });
    if (change === 'effektiv to saldo') set({ method: 'saldo', methodChange: { validFrom: '2026-01-01' }, ...one(620) });
    if (change === 'saldo to effektiv') set({ method: 'effektiv', methodChange: { validFrom: '2026-01-01' } });
  };
  return w;
}

/** The first act of an event, and the event itself: a refusal of the verb is the answer of the cell. */
function run(w, event, { first, second }, liable) {
  const code = (c) => (liable ? { taxCode: c } : { taxCode: 'none' });
  const gross = liable ? 100000 + Math.round(100000 * rate(first)) : 100000;
  const on = (day) => (w.now = `${day}T09:00:00.000Z`);
  const item = liable ? ['3200', 100000, 'UST81'] : [null, 100000, undefined, { taxCode: undefined }];
  const sell = () => w.invoice([item], first);
  const buy = () => w.do('record_expense', { vendorId: w.vendor, billDate: first, dueDate: first, amountMinor: gross, amountIsGross: true, expenseAccountId: w.acc('4400'), description: 'Ware', ...code('VST-M') }).vendorBillId;
  on(first);
  const id = event === 'late invoice' ? null : event === 'reverse' ? must(w.post(first, [['1100', gross], ['3200', -100000, ...(liable ? ['UST81'] : [])], ...(liable ? [['2200', 100000 - gross]] : [])])).entryId : EVENTS.indexOf(event) < 5 ? sell() : buy();
  w.turn();
  on(second);
  const pay = (minus, more) => w.payIn(id, gross - minus, more, second);
  switch (event) {
    case 'reverse': return w.try('reverse_entry', { entryId: id, date: second });
    case 'credit note': return w.try('issue_credit_note', { creditNoteId: w.do('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document.id });
    case 'Skonto': return pay(liable ? 2000 + Math.round(2000 * rate(first)) : 2000, { skontoMinor: 2000 });
    case 'write-off': return pay(5000, { writeOffMinor: 5000 });
    case 'late invoice': return w.try('issue_invoice', { invoiceId: w.draft([item], first) });
    case 'move of code': return w.try('correct_vendor_bill_vat', { vendorBillId: id, taxCode: 'VST-I', date: second, reason: 'Investition' });
    case 'supplier credit': return w.try('post_vendor_credit', { vendorCreditId: w.do('create_vendor_credit', { correctsBillId: id, creditDate: second, amountMinor: gross }).vendorCreditId });
    default: return w.try('void_vendor_bill', { vendorBillId: id, date: second, reason: 'falsch' });
  }
}

const rowsOf = (w) => w.store.db.prepare('SELECT * FROM journal_line ORDER BY rowid').all().map((r) => JSON.stringify(r));

function cell(name, change, event) {
  const w = open(name, change);
  const days = CHANGES[change];
  const seen = [];
  const { turn } = w;
  w.turn = () => (turn(), seen.push(...rowsOf(w)));
  const done = run(w, event, days, name !== 'not liable');
  assert.deepEqual(rowsOf(w).slice(0, seen.length), seen, 'the event changed no row of journal_line');
  if (!done.ok) return done.error;
  assert.ok(rowsOf(w).length > seen.length, 'the event wrote rows');
  if (name === 'not liable') assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number IN ('2200', '1170', '1171')").get().n, 0, 'no VAT outside the duty');
  // The quarter or half-year of the event: the method of its first day says which.
  const [y, m] = [days.second.slice(0, 4), Number(days.second.slice(5, 7))];
  const half = name.startsWith('saldo') ? change !== 'saldo to effektiv' : change === 'effektiv to saldo';
  const span = half ? (m < 7 ? ['01-01', '06-30'] : ['07-01', '12-31']) : m < 4 ? ['01-01', '03-31'] : ['07-01', '09-30'];
  const r = w.ret({ periodStart: `${y}-${span[0]}`, periodEnd: `${y}-${span[1]}` });
  return r.ok ? Object.fromEntries(r.lines.filter((l) => l.baseMinor || l.taxMinor).map((l) => [l.code, [l.baseMinor, l.taxMinor]])) : r.error;
}

const all = WORLDS.flatMap((name) => Object.keys(CHANGES).flatMap((change) => EVENTS.map((event) => ({ name, change, event, ...CELLS[name]?.[change]?.[event] }))));

for (const { name, change, event, expected, todo, entfaellt } of all) {
  if (expected === undefined || entfaellt !== undefined) continue;
  test(`${name} | ${change} | ${event}`, todo ? { todo } : {}, () => assert.deepEqual(cell(name, change, event), expected));
}

test('each open cell runs, and today answers another figure: a build that repairs one takes its mark off', () => {
  for (const { name, change, event, expected } of all.filter((c) => c.todo)) assert.notDeepEqual(cell(name, change, event), expected, `${name} | ${change} | ${event} is repaired: remove its todo`);
});

test('the table is whole: every cell expects something or says why it cannot occur, and the debt does not grow', (t) => {
  for (const c of all) assert.ok((c.expected !== undefined) !== (typeof c.entfaellt === 'string' && c.entfaellt.length > 10), `${c.name} | ${c.change} | ${c.event}`);
  const run = all.filter((c) => c.expected !== undefined);
  const owed = OWED_COLUMNS.length + OWED_EVENTS.length;
  t.diagnostic(`cells ${all.length}, run ${run.length}, todo ${run.filter((c) => c.todo).length}, entfällt ${all.length - run.length}, owed columns and events ${owed}`);
  assert.equal(owed, OWED_MAX, 'an owed row was added or paid: a new one needs its cells, a paid one lowers the number');
  assert.equal(Math.max(...run.map((c) => c.since)), VAT_RETURN_REVISION, 'a build that moves a figure marks its cells with the new revision');
});
