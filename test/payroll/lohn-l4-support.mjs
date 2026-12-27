// Test support for Lohn slice L4 (US-Q02.12 to US-Q02.15): the L1c book of Petra and Quirin, in 2027, at a chosen day.
// SYNTHETIC BY CONSTRUCTION: people, IBANs and amounts are the invented ones of `lohn-l1c-support.mjs`.

import { fixedClock } from '../../dist/core/clock.js';
import { reverseEntry, postEntry } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { payrollPayoutProfileSet, payrollAdvancePost } from '../../dist/core/payroll/payout.js';
import { payrollClaimSettle, listPayrollNetClaims } from '../../dist/core/payroll/netClaims.js';
import { book, set, pay, settle, claimOf, handRepayment, must, IBAN_A } from './lohn-l1c-support.mjs';

export * from './lohn-l1c-support.mjs';

/** The same book on another day: its verbs read this clock. */
export const at = (t, day) => ({ ...t, ctx: { ...t.ctx, clock: fixedClock(`${day}T09:00:00.000Z`) } });

/** A 2027 book, read on 15.12.2027 unless `day` says otherwise. */
export const book27 = (opts = {}, day = '2027-12-15') => at(book(opts), day);

/** A new profile version of P with these fields on top of the salary IBAN. */
export function profileP(t, fields, key) {
  return must(payrollPayoutProfileSet(t.ctx, { employeeId: t.P, iban: IBAN_A, ...fields, idempotencyKey: `pp-${key}` }), `profile ${key}`);
}

export function advance(t, amountMinor, date, key, extra = {}) {
  return payrollAdvancePost(t.ctx, { employeeId: t.P, amountMinor, date, bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: key, ...extra });
}

/** A run of `month` that carries P at `netMinor` (negative: a claim) and answers P's claim of the month. */
export function carry(t, month, netMinor, key, extra = {}) {
  const run = must(pay(t, month, [{ employeeId: t.P, netMinor }, { employeeId: t.Q, netMinor: 500000 }], key, extra), `run ${key}`);
  return { run, claim: claimOf(t, t.P, month) };
}

/** P paid `amountMinor` back on `date`, booked by hand and recorded against the claim. */
export function paidIn(t, claimId, amountMinor, date, key) {
  const entryId = handRepayment(t, amountMinor, date, `${key}-e`);
  const move = must(settle(t, { claimId, kind: 'paid_in', amountMinor, entryId, payerConfirmed: true, reason: 'Rückzahlung', idempotencyKey: key }), `paid_in ${key}`);
  return { entryId, moveId: move.moveId };
}

/** Reverse an entry on a day of the test's choosing. */
export function stornoOn(t, entryId, date, key) {
  return must(reverseEntry(t.ctx, { entryId, date, idempotencyKey: key }), `reverse ${key}`).reversalId;
}

export const setOff = (t, claimId, fromClaimId, amountMinor, date, key, extra = {}) =>
  payrollClaimSettle(t.ctx, { claimId, fromClaimId, kind: 'set_off', amountMinor, date, declaredOn: date, confirm: true, idempotencyKey: key, ...extra });

export const undoSetOff = (t, claimId, undoMoveId, amountMinor, date, key) =>
  payrollClaimSettle(t.ctx, { claimId, undoMoveId, kind: 'set_off_undo', amountMinor, date, confirm: true, idempotencyKey: key });

/** `owed/open` of a claim id, in Rappen. */
export function figures(t, claimId) {
  const c = must(listPayrollNetClaims(t.ctx, {}), 'list').claims.find((x) => x.claimId === claimId);
  return [c.owedMinor, c.openMinor];
}

/** The verb through its registry entry, as an actor. */
export const verb = (t, name, input, actor = 'user_1') =>
  getAction(name).run({ store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor }, { workspaceId: t.workspaceId, ...input });

export { postEntry, set, must };
