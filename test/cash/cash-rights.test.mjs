// @ts-nocheck
// D243 R06 ka-multi-right, applied to every slice at integration: each cash write that posts answers A02's in-engine
// `post` assert with the cash right its gate names, so a cashier who holds the cash rights but not `post` books the
// Kasse, counts and closes it, and is still refused a general journal entry. SYNTHETIC DATA ONLY ("Beispiel Kiosk
// GmbH", invented amounts).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { bookCashEntry } from '../../dist/core/cash/book/entries.js';
import { importCashBook } from '../../dist/core/cash/book/importBook.js';
import { recordCashCount } from '../../dist/core/cash/count/count.js';
import { closeCashDay, reopenCashDay } from '../../dist/core/cash/count/close.js';
import { postCashTakings } from '../../dist/core/cash/takings/takings.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const DAY = '2026-03-02';

/** A capability port holding exactly `held`, recording every ask. */
function port(held) {
  const asked = [];
  return {
    asked,
    assert: (c) => (asked.push(c), held.includes(c) ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }),
  };
}

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Beispiel Kiosk GmbH', 'kiosk');
  const h = { ...deps, actor: 'studio' };
  const call = (verb, input = {}) => getAction(verb).run(h, { workspaceId, ...input });
  const ctxWith = (held) => {
    const p = port(held);
    return { p, ctx: makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids, capabilities: p }) };
  };
  const fund = (minor, key) => {
    const r = call('post_entry', {
      date: DAY,
      description: 'Bargeld vom Bankkonto',
      source: 'manual',
      lines: [{ account: accId('1000'), debit: minor }, { account: accId('1020'), credit: minor }],
      idempotencyKey: key,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { deps, workspaceId, accId, call, ctxWith, fund };
}

test('the declared gates: every cash write names its cash right, every cash read cash.read (R06 spec §5)', () => {
  const want = {
    book_cash_entry: 'cash.enter',
    import_cash_book: 'cash.enter',
    post_cash_takings: 'cash.enter',
    sell_voucher: 'cash.enter',
    pos_sale_post: 'cash.enter',
    pos_refund_post: 'cash.enter',
    transfer_cash: 'cash.enter',
    record_cash_count: 'cash.count',
    confirm_cash_count: 'cash.count',
    close_cash_day: 'cash.close',
    reopen_cash_day: 'cash.close',
    cash_book: 'cash.read',
    list_cash_counts: 'cash.read',
    cash_z_report: 'cash.read',
    list_cash_takings: 'cash.read',
    pos_sales_list: 'cash.read',
    list_cash_registers: 'cash.read',
    set_cash_reason: 'manage_settings',
    archive_cash_reason: 'manage_settings',
  };
  for (const [verb, cap] of Object.entries(want)) assert.equal(CAPABILITY_FOR_ACTION[verb], cap, verb);
  // Voiding a sale takes its booking back, which has a right of its own (`cancelRight.ts`).
  assert.deepEqual(CAPABILITY_FOR_ACTION.pos_sale_void, ['cash.enter', 'cancel_bookings']);
  // A receipt by mail leaves the house: reading the Kasse is not enough.
  assert.deepEqual(CAPABILITY_FOR_ACTION.pos_receipt_email, ['cash.read', 'send']);
});

test('a cashier (cash.enter only) books a Kasse entry and the takings; the engine asks post, then cash.enter', () => {
  const t = world();
  t.fund(50_000, 'fund');
  const { p, ctx } = t.ctxWith(['cash.enter']);
  const r = bookCashEntry(ctx, { direction: 'out', amountMinor: 1_200, date: DAY, reasonId: 'porto', party: 'Post', idempotencyKey: 'e1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(p.asked.slice(0, 2), ['post', 'cash.enter']);

  const takings = postCashTakings(ctx, {
    day: DAY,
    lines: [{ rate: 8.1, grossMinor: 10_810 }],
    tenders: [{ tender: 'cash', amountMinor: 10_810 }],
    idempotencyKey: 't1',
  });
  assert.equal(takings.ok, true, JSON.stringify(takings));

  const csv = Buffer.from('Datum;Text;Einnahme;Ausgabe;Grund;Partei\n02.03.2026;Kaffee;;350;uebriger_aufwand;Café Muster\n', 'utf8').toString('base64');
  const imported = importCashBook(ctx, { content: csv, filename: 'kasse.csv', idempotencyKey: 'i1' });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.bookedCount, 1, JSON.stringify(imported));

  // The same cashier is refused a general journal entry: the cash right answers the Kasse's verbs only.
  const general = postEntry(ctx, {
    date: DAY,
    description: 'x',
    source: 'manual',
    lines: [{ account: t.accId('6500'), debit: 100 }, { account: t.accId('1020'), credit: 100 }],
    idempotencyKey: 'g1',
  });
  assert.equal(general.ok, false);
  assert.equal(general.error, 'permission_denied');
  assert.equal(general.capability, 'post');
});

test('a role without the cash right is refused, naming the right; nothing is posted', () => {
  const t = world();
  t.fund(50_000, 'fund');
  const before = t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const { ctx } = t.ctxWith(['cash.read', 'cash.count']);
  const r = bookCashEntry(ctx, { direction: 'out', amountMinor: 1_200, date: DAY, reasonId: 'porto', party: 'Post', idempotencyKey: 'e1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'permission_denied');
  assert.equal(r.capability, 'cash.enter');
  const after = t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  assert.equal(after, before);
});

test('a counter (cash.count) books the difference of a count; a closer (cash.close) closes with an inline count and reopens', () => {
  const t = world();
  t.fund(20_000, 'fund');
  const counter = t.ctxWith(['cash.count']).ctx;
  const counted = recordCashCount(counter, { day: DAY, countedMinor: 19_950, idempotencyKey: 'c1' });
  assert.equal(counted.ok, true, JSON.stringify(counted));
  assert.equal(counted.count.differenceMinor, -50);
  assert.ok(counted.count.differenceEntryId, 'the shortfall is its own entry');

  const closer = t.ctxWith(['cash.close']).ctx;
  const closed = closeCashDay(closer, { day: '2026-03-03', countedMinor: 19_900, idempotencyKey: 'cl1' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const reopened = reopenCashDay(closer, { day: '2026-03-03', reason: 'Beleg nachgetragen', idempotencyKey: 'ro1' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
});
