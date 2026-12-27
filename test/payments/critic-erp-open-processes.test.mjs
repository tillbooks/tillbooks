// @ts-nocheck
/** Critic probe (D344 part 1): two real processes on one book, at the same moment. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordPayment, getPayment } from '../../dist/core/payments/index.js';
import { listOpenItems } from '../../dist/core/debtors/index.js';
import { setup, issueInvoice, GROSS_MINOR } from './support.mjs';

const DIST = new URL('../../dist/', import.meta.url).href;
const CHILD = `const { SqliteStore } = await import('DIST/core/store/sqlite-store.js');
const { systemIdGen } = await import('DIST/core/ids.js');
const { fixedClock } = await import('DIST/core/clock.js');
const { makeContext } = await import('DIST/core/context.js');
const { ledgerPorts } = await import('DIST/core/ledger/index.js');
const P = await import('DIST/core/payments/index.js');
const [,, location, ws, at, act, a1, a2, key] = process.argv;
const clock = fixedClock('2026-07-19T00:00:00.000Z');
const store = new SqliteStore({ location, clock });
const ctx = makeContext(store, { workspaceId: ws, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: ws, ids: systemIdGen }) });
while (Date.now() < Number(at)) {}
let r;
if (act === 'release') r = P.releasePaymentAllocation(ctx, { allocationId: a1, intent: 'release_allocation', idempotencyKey: key });
if (act === 'reverse') r = P.reversePayment(ctx, { paymentId: a1, intent: 'reverse_payment', idempotencyKey: key });
if (act === 'allocate') r = P.allocatePayment(ctx, { paymentId: a1, allocations: [{ documentId: a2, amountMinor: 54050 }], intent: 'allocate_payment', idempotencyKey: key });
console.log(JSON.stringify({ ok: r.ok, error: r.error }));
`;
const run = (file, args) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [file, ...args]); p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', () => done(out)); });
const PAIRS = [['release', 'release'], ['release', 'reverse'], ['release', 'allocate'], ['reverse', 'allocate']];
for (const [one, two] of PAIRS) test(`${one} and ${two} at once`, async () => {
  for (let round = 0; round < 3; round += 1) {
    const dir = mkdtempSync(join(tmpdir(), 'till-critic-'));
    const file = join(dir, 'child.mjs');
    writeFileSync(file, CHILD.replaceAll('DIST/', DIST));
    const location = join(dir, 'book.db');
    const t = setup({ location });
    try {
      const a = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a' });
      const c = issueInvoice(t.ctx, { contactId: t.customerId, key: 'c', netMinor: 50000 });
      const p = recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR + 54050, bankAccountId: t.bankId, counterpartyId: t.customerId, allocations: [{ documentId: a.id, amountMinor: GROSS_MINOR }], intent: 'post_payment', idempotencyKey: 'p' });
      assert.equal(p.ok, true, JSON.stringify(p));
      const alloc = getPayment(t.ctx, { paymentId: p.paymentId }).payment.allocations[0].id;
      const at = String(Date.now() + 2500);
      const args = (act, key) => [location, t.workspaceId, at, act, act === 'release' ? alloc : p.paymentId, c.id, key];
      const [x, y] = (await Promise.all([run(file, args(one, 'k1')), run(file, args(two, 'k2'))])).map((s) => { try { return JSON.parse(s); } catch { throw new Error(s); } });
      const rows = t.store.db.prepare('SELECT * FROM payment_allocation').all();
      const reversed = t.store.db.prepare('SELECT status FROM payment WHERE id = ?').get(p.paymentId).status === 'reversed';
      const live = reversed ? 0 : rows.reduce((n, r) => n + r.payment_amount_minor, 0);
      const oi = listOpenItems(t.ctx, {});
      const status = (id) => t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id).status;
      const what = `${one}/${two} round ${round}: ${JSON.stringify([x, y])}`;
      assert.equal(oi.reconciled, true, what);
      assert.ok(live >= 0 && live <= GROSS_MINOR + 54050, what);
      assert.ok(rows.filter((r) => r.releases_allocation_id !== null).length <= 1, what);
      const paid = (id) => (reversed ? 0 : rows.filter((r) => r.target_id === id).reduce((n, r) => n + r.amount_minor, 0));
      assert.equal(status(a.id), paid(a.id) === GROSS_MINOR ? 'settled' : 'issued', what);
      assert.equal(status(c.id), paid(c.id) === 54050 ? 'settled' : 'issued', what);
      if (one === two) assert.equal([x, y].filter((r) => r.ok).length, 1, what);
      if (two === 'reverse') assert.equal(reversed, y.ok, what);
      assert.ok([x, y].some((r) => r.ok), what);
    } finally { t.store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});
