// @ts-nocheck
/** Critic probe (D344 part 1): a random walk over the head office relation, merges, erasures; and who may then pay for whom. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordPayment, previewPayment, allocatePayment, releasePaymentAllocation, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setHeadOffice, mergeContacts } from '../../dist/core/sales/index.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, addCustomer, issueInvoice, counts, accountBalance } from '../payments/support.mjs';

const rng = (s) => () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
const DATE = '2026-07-19';
const pay = (t, over, key) => recordPayment(t.ctx, { direction: 'incoming', date: DATE, bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...over });
const must = (r, what) => { assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`); return r; };

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) test(`relation walk ${seed}`, () => {
  const t = setup();
  const r = rng(seed * 7919);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const ids = [t.customerId, ...[1, 2, 3, 4, 5, 6, 7].map((n) => addCustomer(t.ctx, `Firma ${n} AG`, `c${n}`))];
  const inv = ids.map((c, i) => issueInvoice(t.ctx, { contactId: c, key: `i${i}`, netMinor: 1000 + i }));
  const survivor = (id) => { for (;;) { const row = t.store.db.prepare('SELECT merged_into_id AS m FROM contact WHERE id = ?').get(id); if (!row.m) return id; id = row.m; } };
  let n = 0;
  for (let step = 0; step < 60; step += 1) {
    const what = `seed ${seed} step ${step}`;
    const a = pick(ids), b = pick(ids);
    if (r() < 0.75) setHeadOffice(t.ctx, { contactId: a, headOfficeId: r() < 0.15 ? null : b, ...(r() < 0.8 ? { headOfficePays: true } : {}), ...{}, idempotencyKey: `s${(n += 1)}` });
    else if (r() < 0.35) mergeContacts(t.ctx, { sourceId: a, targetId: b, sourceContactId: a, targetContactId: b, idempotencyKey: `m${(n += 1)}` });
    const rel = t.store.db.prepare('SELECT * FROM contact_head_office').all();
    const heads = new Set(rel.map((x) => x.head_office_id));
    for (const x of rel) {
      assert.notEqual(x.contact_id, x.head_office_id, what);
      assert.equal(heads.has(x.contact_id), false, `${what}: a second level`);
      assert.equal(survivor(x.contact_id), x.contact_id, `${what}: a tombstone as branch`);
      assert.equal(survivor(x.head_office_id), x.head_office_id, `${what}: a tombstone as head`);
    }
    // every payer against every invoice: allowed exactly when it is their own or the relation says so
    if (step % 6 === 0) for (const p of ids) for (const d of inv) {
      const owner = survivor(d.contactId);
      const res = previewPayment(t.ctx, { direction: 'incoming', date: DATE, amountMinor: d.totalMinor, bankAccountId: t.bankId, counterpartyId: p, allocations: [{ documentId: d.id, amountMinor: d.totalMinor }] });
      const mayPay = survivor(p) === p && (owner === p || rel.some((x) => x.contact_id === owner && x.head_office_id === p && x.head_office_pays === 1));
      assert.equal(res.ok, mayPay, `${what}: ${p} for ${owner}: ${JSON.stringify(res).slice(0, 200)}`);
    }
  }
});

test('merges between plan and commit: the head, the branch, and the payer into a stranger', () => {
  for (const which of ['branch', 'head', 'branch into the head']) {
    const t = setup();
    const b = addCustomer(t.ctx, 'Filiale AG', 'b');
    const z = addCustomer(t.ctx, 'Ziel AG', 'z');
    must(setHeadOffice(t.ctx, { contactId: b, headOfficeId: t.customerId, headOfficePays: true, idempotencyKey: 'h' }), 'set');
    const d = issueInvoice(t.ctx, { contactId: b, key: 'd' });
    const before = counts(t.store, t.workspaceId);
    const real = t.ctx.store.rememberIdempotent.bind(t.ctx.store);
    let merged;
    t.ctx.store.rememberIdempotent = (ws, key, verb, work) => {
      if (verb === 'record_payment') {
        t.ctx.store.rememberIdempotent = real;
        const [s, g] = which === 'branch' ? [b, z] : which === 'head' ? [t.customerId, z] : [b, t.customerId];
        merged = mergeContacts(t.ctx, { sourceId: s, targetId: g, sourceContactId: s, targetContactId: g, idempotencyKey: 'mm' });
      }
      return real(ws, key, verb, work);
    };
    const res = pay(t, { amountMinor: d.totalMinor + 500, counterpartyId: t.customerId, allocations: [{ documentId: d.id, amountMinor: d.totalMinor }] }, 'p');
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(res.error, 'allocation_counterparty_mismatch', `${which}: ${JSON.stringify(res)}`);
    assert.deepEqual(counts(t.store, t.workspaceId), before);
  }
});

test('a payer nobody named is never the head office, on record; parked money of a derived payer', () => {
  const t = setup();
  const b = addCustomer(t.ctx, 'Filiale AG', 'b');
  must(setHeadOffice(t.ctx, { contactId: b, headOfficeId: t.customerId, headOfficePays: true, idempotencyKey: 'h' }), 'set');
  const own = issueInvoice(t.ctx, { contactId: t.customerId, key: 'o' });
  const d = issueInvoice(t.ctx, { contactId: b, key: 'd' });
  const both = [own, d].map((x) => ({ documentId: x.id, amountMinor: x.totalMinor }));
  for (const allocations of [both, [...both].reverse()]) assert.equal(pay(t, { amountMinor: own.totalMinor + d.totalMinor, allocations }, 'u').error, 'allocation_counterparty_mismatch');
  const p = must(pay(t, { amountMinor: d.totalMinor, allocations: [both[1]] }, 'v'), 'unnamed, one branch invoice');
  assert.equal(t.store.db.prepare('SELECT counterparty_id AS c FROM payment WHERE id = ?').get(p.paymentId).c, b, 'then it is the branch');
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), own.totalMinor);
});
