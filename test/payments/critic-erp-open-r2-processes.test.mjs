// @ts-nocheck
/** Critic probe, second reading (D344 part 1): two real processes at the same moment, on the duplicate reason and on the end of the relation. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { listOpenItems } from '../../dist/core/debtors/index.js';
import { setHeadOffice } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, addCustomer, issueInvoice, GROSS_MINOR } from './support.mjs';

const DIST = new URL('../../dist/', import.meta.url).href;
const CHILD = `const { SqliteStore } = await import('DIST/core/store/sqlite-store.js');
const { systemIdGen } = await import('DIST/core/ids.js');
const { fixedClock } = await import('DIST/core/clock.js');
const { getAction } = await import('DIST/api/registry.js');
const [,, location, at, verb, input] = process.argv;
const clock = fixedClock('2026-07-19T00:00:00.000Z');
const store = new SqliteStore({ location, clock });
const deps = { store, clock, ids: systemIdGen, actor: 'studio' };
while (Date.now() < Number(at)) {}
console.log(JSON.stringify(getAction(verb).run(deps, JSON.parse(input))));
store.close();
`;
const run = (file, args) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [file, ...args]); p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', () => done(out)); });
async function race(build) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r2-'));
  const file = join(dir, 'child.mjs');
  writeFileSync(file, CHILD.replaceAll('DIST/', DIST));
  const t = setup({ location: join(dir, 'book.db') });
  try {
    const { calls, judge } = build(t);
    const at = String(Date.now() + 5000);
    const answers = (await Promise.all(calls.map(([verb, input]) => run(file, [join(dir, 'book.db'), at, verb, JSON.stringify({ workspaceId: t.workspaceId, ...input })])))).map((s) => { try { return JSON.parse(s.trim().split('\n').at(-1)); } catch { throw new Error(s); } });
    judge(answers);
  } finally { t.store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const askReason = (t) => { const r = getAction('settings_set').run(t.deps, { workspaceId: t.workspaceId, key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x', idempotencyKey: 's' }); assert.equal(r.ok, true, JSON.stringify(r)); };
const pay = (t, over) => ({ direction: 'incoming', date: '2026-07-19', amountMinor: 33300, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: 'post_payment', ...over });

for (let round = 0; round < 3; round += 1) {
  test(`two people give a reason for the same earlier payment at once, round ${round}: one books, the other is asked again`, () => race((t) => {
    askReason(t);
    const a = recordPayment(t.ctx, { ...pay(t), idempotencyKey: 'a' }).paymentId;
    const call = (k) => ['record_payment', pay(t, { duplicateReason: 'Zwei Raten', duplicateReasonFor: [a], idempotencyKey: k })];
    return { calls: [call('k1'), call('k2')], judge: (ans) => {
      assert.deepEqual(ans.map((x) => x.ok).sort(), [false, true], JSON.stringify(ans));
      assert.equal(ans.find((x) => !x.ok).error, 'duplicate_payments_changed');
      assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, 2);
    } };
  }));
  test(`the same key twice at once, round ${round}: one payment`, () => race((t) => {
    askReason(t);
    const a = recordPayment(t.ctx, { ...pay(t), idempotencyKey: 'a' }).paymentId;
    const call = ['record_payment', pay(t, { duplicateReason: 'Zwei Raten', duplicateReasonFor: [a], idempotencyKey: 'k' })];
    return { calls: [call, call], judge: (ans) => {
      assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, 2, 'rows: one payment under one key');
      // Whoever loses the race may get the first answer or a refusal, never the question whether its own payment is a duplicate.
      const own = ans.find((x) => x.ok).paymentId;
      for (const x of ans) assert.equal((x.newPaymentIds ?? []).includes(own), false, JSON.stringify(ans));
    } };
  }));
  test(`the relation ends while the head office pays, round ${round}`, () => race((t) => {
    const b = addCustomer(t.ctx, 'Filiale AG', 'b');
    assert.equal(setHeadOffice(t.ctx, { contactId: b, headOfficeId: t.customerId, headOfficePays: true, idempotencyKey: 'h' }).ok, true);
    const inv = issueInvoice(t.ctx, { contactId: b, key: 'i' });
    return { calls: [
      ['record_payment', pay(t, { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], idempotencyKey: 'k' })],
      ['contacts_set_head_office', { contactId: b, headOfficeId: null, idempotencyKey: 'e' }],
    ], judge: ([p, e]) => {
      assert.equal(e.ok, true, JSON.stringify(e));
      if (!p.ok) assert.equal(p.error, 'allocation_counterparty_mismatch', JSON.stringify(p));
      const status = () => t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status;
      assert.equal(status(), p.ok ? 'settled' : 'issued');
      assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM contact_head_office').get().n, 0);
      assert.equal(listOpenItems(t.ctx, {}).reconciled, true);
      if (p.ok) { assert.equal(reversePayment(t.ctx, { paymentId: p.paymentId, intent: 'reverse_payment', idempotencyKey: 'rv' }).ok, true); assert.equal(status(), 'issued'); }
    } };
  }));
}
