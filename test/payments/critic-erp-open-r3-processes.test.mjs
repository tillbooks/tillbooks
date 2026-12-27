// @ts-nocheck
/**
 * Critic probe, third reading (D344 part 1): the same request from two real processes at once, incoming, outgoing and with the
 * preview digest, and one key for two payments. The loser answers the first result or a conflict, and one payment stands. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAction } from '../../dist/api/registry.js';
import { setup } from './support.mjs';

const DIST = new URL('../../dist/', import.meta.url).href;
const CHILD = `const { SqliteStore } = await import('DIST/core/store/sqlite-store.js');
const { systemIdGen } = await import('DIST/core/ids.js');
const { fixedClock } = await import('DIST/core/clock.js');
const { getAction } = await import('DIST/api/registry.js');
const [,, location, at, input] = process.argv;
const clock = fixedClock('2026-07-19T00:00:00.000Z');
const store = new SqliteStore({ location, clock });
const deps = { store, clock, ids: systemIdGen, actor: 'studio' };
let looks = 0; const own = store.recallIdempotent.bind(store);
store.recallIdempotent = (...a) => { const r = own(...a); if (a[2] === 'record_payment') looks += r === undefined ? 1 : 100; return r; };
while (Date.now() < Number(at)) {}
const answer = getAction('record_payment').run(deps, JSON.parse(input));
console.log(JSON.stringify({ answer, looks }));
store.close();
`;
const run = (file, args) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [file, ...args]); p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d)); p.on('close', () => done(out)); });
const ROUNDS = Number(process.env.CRITIC_ROUNDS ?? 2);
const KINDS = {
  incoming: [{}, {}],
  outgoing: [{ direction: 'outgoing' }, { direction: 'outgoing' }],
  digest: [{ digest: true }, { digest: true }],
  'two payments': [{}, { amountMinor: 1100 }],
};
for (const [kind, sides] of Object.entries(KINDS)) for (let round = 0; round < ROUNDS; round += 1) test(`${kind}, round ${round}`, async (tt) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r3-'));
  const file = join(dir, 'child.mjs');
  writeFileSync(file, CHILD.replaceAll('DIST/', DIST));
  const t = setup({ location: join(dir, 'book.db') });
  try {
    const verb = (name, input) => { const r = getAction(name).run(t.deps, { workspaceId: t.workspaceId, ...input }); assert.equal(r.ok, true, JSON.stringify(r)); return r; };
    verb('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x', idempotencyKey: 's' });
    const base = { direction: 'incoming', date: '2026-07-19', amountMinor: 33300, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: 'post_payment' };
    const a = verb('record_payment', { ...base, ...(kind === 'outgoing' ? { direction: 'outgoing' } : {}), idempotencyKey: 'a' }).paymentId;
    const calls = sides.map(({ digest, ...over }) => {
      const call = { ...base, ...over, duplicateReason: 'Zwei Raten' };
      const expectPreviewSha256 = digest ? verb('preview_payment', call).previewSha256 : undefined;
      return { workspaceId: t.workspaceId, ...call, duplicateReasonFor: [a], idempotencyKey: 'k', expectPreviewSha256 };
    });
    const at = String(Date.now() + 3000);
    const out = (await Promise.all(calls.map((c) => run(file, [join(dir, 'book.db'), at, JSON.stringify(c)])))).map((s) => { try { return JSON.parse(s.trim().split('\n').at(-1)); } catch { throw new Error(s); } });
    tt.diagnostic(`looks ${out.map((o) => o.looks).join(' and ')}, answers ${out.map((o) => (o.answer.ok ? 'ok' : o.answer.error)).join(' and ')}`);
    const answers = out.map((o) => o.answer);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, 2);
    if (kind === 'two payments') assert.deepEqual(answers.map((x) => x.error ?? 'ok').sort(), ['idempotency_key_conflict', 'ok']);
    else assert.deepEqual(answers[0], answers[1]);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, 2, 'one entry per payment');
  } finally { t.store.close(); rmSync(dir, { recursive: true, force: true }); }
});
