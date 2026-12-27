// I1 (benchmark of 23.12.2026): «Nichts wartet» while a receipt waited. Receipts under review stand in Pendenzen.
//
// What the provider promises: every capture under review lists once, with its supplier, amount and due day where the
// paper says them; the earliest due day first and a past one `overdue`; a committed or discarded one does not list; the
// count is the true number, past any page; `attention.receipts = off` lists none; another workspace's receipt never
// shows (§H-TENANT); the queue holds exactly the receipts the Belegeingang has under review.
//
// SYNTHETIC BY CONSTRUCTION: every company, supplier and figure here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { attentionList, attentionSummary } from '../../dist/core/attention/index.js';
import { ATTENTION_PROVIDERS } from '../../dist/core/attention/providers.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { world } from '../banking/bank-inbox-support.mjs';
import { lines, receipt as captured } from '../banking/a41-beleg-support.mjs';

const ctxOf = (fx, workspaceId = fx.workspaceId) =>
  makeContext(fx.deps.store, { workspaceId, actor: fx.deps.actor ?? 'studio', clock: fx.deps.clock, ids: fx.deps.ids });

const dayFrom = (iso, days) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const waiting = (fx, workspaceId) => {
  const out = attentionList(ctxOf(fx, workspaceId), { queueId: 'captures_waiting', limit: 50 });
  assert.equal(out.ok, true);
  return out.items;
};
const countOf = (fx, workspaceId) => (attentionSummary(ctxOf(fx, workspaceId)).queues ?? []).find((q) => q.queueId === 'captures_waiting')?.count ?? 0;

const call = (fx, workspaceId, verb, input) => {
  const res = getAction(verb).run(fx.deps, { workspaceId, ...input });
  assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};
const receipt = (fx, name, fields = {}, workspaceId = fx.workspaceId) => {
  const { captureId } = call(fx, workspaceId, 'capture_document', {
    contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'),
    mime: 'application/pdf',
    filename: `${name}.pdf`,
    idempotencyKey: `c:${name}`,
  });
  const list = Object.entries(fields).map(([key, value]) => ({ key, value }));
  if (list.length > 0) call(fx, workspaceId, 'capture_extract', { captureId, source: 'operator', fields: list, idempotencyKey: `x:${name}` });
  return captureId;
};

test('the setting: on by default, a D172 entry of the Pendenzen area', () => {
  const s = settingDef('attention.receipts');
  assert.equal(s.default, 'on');
  assert.deepEqual(s.schema, { type: 'enum', values: ['on', 'off'] });
  assert.equal(s.area.id, 'G15');
});

test('the queue is registered as work to do and opens the Belegeingang', () => {
  const p = ATTENTION_PROVIDERS.find((x) => x.queueId === 'captures_waiting');
  assert.ok(p, 'captures_waiting is in the live registry');
  assert.deepEqual([p.area, p.kind, p.deepLinkRoute, p.readCapability], ['purchasing', 'do', '/capture-inbox', 'read_master_data']);
});

test('a waiting receipt stands in Pendenzen with supplier, amount and due day; a worked one does not', () => {
  const fx = fixture();
  assert.equal(countOf(fx), 0);
  const today = fx.deps.clock.now();
  const plain = receipt(fx, 'scan-1');
  const later = receipt(fx, 'scan-2', { vendor_name: 'Schreinerei Beispiel', amount: { minor: 54000, currency: 'CHF' }, due_date: dayFrom(today, 12) });
  const late = receipt(fx, 'scan-3', { vendor_name: 'Druckerei Muster', amount: { minor: 12050, currency: 'EUR' }, due_date: dayFrom(today, -3) });
  const soon = receipt(fx, 'scan-4', { due_date: dayFrom(today, 0) });
  call(fx, fx.workspaceId, 'capture_discard', { captureId: receipt(fx, 'scan-5'), idempotencyKey: 'd5' });

  const items = waiting(fx);
  assert.deepEqual(items.map((i) => [i.entityId, i.urgency]), [[late, 'overdue'], [soon, 'due'], [later, 'open'], [plain, 'open']]);
  assert.deepEqual([items[0].titleParams.vendor, items[0].amountMinor, items[0].currency, items[0].dueAt], ['Druckerei Muster', 12050, 'EUR', dayFrom(today, -3)]);
  assert.equal(items[3].titleParams.file, 'scan-1.pdf');
  assert.equal(items[3].amountMinor, undefined, 'no amount read, none shown');
  assert.equal(items[3].dueAt, undefined);
  for (const i of items) {
    assert.equal(i.entityKind, 'capture');
    assert.deepEqual(i.deepLink, { route: '/capture-inbox', params: { capture: i.entityId } });
  }
  assert.equal(countOf(fx), 4);
  assert.equal(attentionSummary(ctxOf(fx)).routes.find((r) => r.route === '/capture-inbox').count, 4);
});

test('an amount without a currency is in the one the receipt states, else in the book\'s; an impossible day counts as none', () => {
  const fx = fixture();
  const stated = receipt(fx, 'stated', { amount: { minor: 100 }, currency: 'EUR' });
  const silent = receipt(fx, 'silent', { amount: { minor: 200 } });
  const credit = receipt(fx, 'credit', { amount: { minor: 300, currency: 'USD' }, currency: 'EUR', due_date: '2026-06-30' });
  // An old row: today's guard refuses such a day at the door.
  assert.equal(fx.deps.store.db.prepare("UPDATE capture_fields SET value = '\"2026-06-31\"' WHERE capture_id = ? AND key = 'due_date'").run(credit).changes, 1);
  const seen = new Map(waiting(fx).map((i) => [i.entityId, [i.amountMinor, i.currency, i.dueAt, i.urgency]]));
  assert.deepEqual([stated, silent, credit].map((id) => seen.get(id)), [[100, 'EUR', undefined, 'open'], [200, 'CHF', undefined, 'open'], [300, 'USD', undefined, 'open']]);
});

test('a stated currency is never read as the one of the book: small letters are their code, what is no code shows no amount', () => {
  const fx = fixture();
  const cases = [
    [{ amount: { minor: 500, currency: 'eur' } }, [500, 'EUR']],
    [{ amount: { minor: 500 }, currency: 'usd' }, [500, 'USD']],
    [{ amount: { minor: 500, currency: 'Euro' }, currency: 'EUR' }, [undefined, undefined]],
    [{ amount: { minor: 500, currency: '' }, currency: '' }, [500, 'CHF']],
  ].map(([fields, seen], i) => {
    // Rows from before the write refused such a currency: stored as they stood then.
    const id = receipt(fx, `c-${i}`, Object.fromEntries(Object.keys(fields).map((key) => [key, key === 'amount' ? { minor: 1 } : 'CHF'])));
    for (const [key, value] of Object.entries(fields)) {
      fx.deps.store.db.prepare('UPDATE capture_fields SET value = ? WHERE workspace_id = ? AND capture_id = ? AND key = ?').run(JSON.stringify(value), fx.workspaceId, id, key);
    }
    return [id, seen];
  });
  const got = new Map(waiting(fx).map((i) => [i.entityId, [i.amountMinor, i.currency]]));
  for (const [id, seen] of cases) assert.deepEqual(got.get(id), seen);
});

test('a field that was corrected counts as corrected, and today is the day of the book, not of UTC', () => {
  const fx = fixture();
  // 23:30 UTC on 16 July is 01:30 on 17 July in Zurich.
  const late = { ...fx, deps: { ...fx.deps, clock: { now: () => '2026-07-16T23:30:00.000Z' } } };
  fx.call('settings_set', { key: 'time.zone', value: 'Europe/Zurich', idempotencyKey: 'tz' });
  const id = receipt(fx, 'fixed', { vendor_name: 'Falsch AG', amount: { minor: 100, currency: 'CHF' }, due_date: '2026-08-01' });
  call(fx, fx.workspaceId, 'capture_extract', { captureId: id, source: 'operator', fields: [{ key: 'vendor_name', value: 'Richtig AG' }, { key: 'amount', value: { minor: 900, currency: 'CHF' } }, { key: 'due_date', value: '2026-07-16' }], idempotencyKey: 'again' });
  assert.ok(fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM capture_fields WHERE capture_id = ? AND superseded = 1').get(id).n >= 3, 'the old values are kept beside the new ones');
  const [row] = waiting(late);
  assert.deepEqual([row.titleParams.vendor, row.amountMinor, row.dueAt, row.urgency], ['Richtig AG', 900, '2026-07-16', 'overdue']);
});

test('the count is the true number, and the pressing one leads a short page', () => {
  const fx = fixture();
  const today = fx.deps.clock.now();
  for (let i = 0; i < 12; i += 1) receipt(fx, `pile-${i}`);
  const late = receipt(fx, 'pile-late', { due_date: dayFrom(today, -1) });
  const p = ATTENTION_PROVIDERS.find((x) => x.queueId === 'captures_waiting');
  assert.equal(p.count(ctxOf(fx)), 13);
  const page = p.list(ctxOf(fx), { limit: 3 });
  assert.equal(page.length, 3);
  assert.equal(page[0].entityId, late);
});

test('switched off it lists none, and another company never sees the receipt', () => {
  const fx = fixture();
  const mine = receipt(fx, 'mine');
  const other = mintWorkspace(fx.deps, 'Beispiel Zwei GmbH', 'zwei').workspaceId;
  assert.equal(countOf(fx, other), 0);
  const theirs = receipt(fx, 'theirs', {}, other);
  assert.equal(countOf(fx), 1);
  assert.equal(countOf(fx, other), 1);
  assert.deepEqual([waiting(fx), waiting(fx, other)].map((l) => l.map((i) => i.entityId)), [[mine], [theirs]]);
  fx.call('settings_set', { key: 'attention.receipts', value: 'off', idempotencyKey: 'off' });
  assert.equal(countOf(fx), 0);
  assert.equal(countOf(fx, other), 1);
});

test('exactly what the Belegeingang holds: a proposal hides no receipt, its approval closes it', () => {
  const t = world();
  let n = 0;
  const as = (actor) => (name, input) => {
    n += 1;
    const full = { workspaceId: t.workspaceId, idempotencyKey: `p-${n}`, ...input };
    return actor === 'agent' ? JSON.parse(callTool({ ...t.deps, actor }, name, full).content[0].text) : getAction(name).run({ ...t.deps, actor }, full);
  };
  const agent = as('agent');
  const person = as('studio');
  const ids = () => {
    const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
    const hub = attentionList(ctx, { queueId: 'captures_waiting', limit: 50 }).items.map((i) => i.entityId).sort();
    const page = person('list_captures', { status: 'needs_review' });
    assert.deepEqual(hub, page.captures.map((c) => c.id).sort(), 'the hub lists what the page lists');
    assert.equal(attentionSummary(ctx).queues.find((q) => q.queueId === 'captures_waiting')?.count ?? 0, page.total);
    return hub;
  };
  const book = (line, minor, extra = {}) => {
    const r = agent('book_bank_line', { bankTxnId: line, target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: minor }] }, ...extra });
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const done = (r) => assert.equal(r.ok, true, JSON.stringify(r));
  const [l1, l2] = lines(t, [{ amount: 5400 }, { amount: 7700 }]);
  const a = captured(t, { amount: 5400 });
  const b = captured(t, { amount: 7700 });
  const both = [a.captureId, b.captureId].sort();
  assert.deepEqual(ids(), both);

  // The receipt named on the proposal, turned down once: it waited all the time.
  const refused = book(l1, 5400, { attach: [{ fileId: a.fileId }] });
  assert.deepEqual(ids(), both);
  done(person('reject_drafted_action', { actionId: refused, reason: 'Falsches Konto' }));
  assert.deepEqual(ids(), both);
  done(person('approve_drafted_action', { actionId: book(l1, 5400, { attach: [{ fileId: a.fileId }] }) }));
  assert.deepEqual(ids(), [b.captureId]);

  // The receipt a person filed on the open line first; the proposal names no receipt, its approval closes it.
  done(person('assign_beleg', { bankTxnId: l2, fileIds: [b.fileId] }));
  const second = book(l2, 7700);
  assert.deepEqual(ids(), [b.captureId]);
  done(person('approve_drafted_action', { actionId: second }));
  assert.deepEqual(ids(), []);
});

test('through the hub, receipts that arrived on different days: the bill due first on top, and 45 of them over every page', () => {
  const fx = fixture();
  const start = fx.deps.clock.now();
  const at = (n) => (fx.deps.clock = { now: () => `${dayFrom(start, n)}T08:00:00.000Z` });
  // Read on day 59. What is due first arrived last; every third receipt names no day.
  const want = [];
  for (let n = 0; n < 45; n += 1) {
    at(n);
    const due = n % 3 === 0 ? null : dayFrom(start, 90 - n);
    want.push({ id: receipt(fx, `b${n}`, due === null ? {} : { vendor_name: `Lieferant ${n}`, due_date: due }), due, n });
  }
  at(59);
  const today = dayFrom(start, 59);
  const level = (r) => (r.due === null || r.due > today ? 2 : r.due < today ? 0 : 1);
  want.sort((a, b) => level(a) - level(b) || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.n - b.n);
  const order = want.map((r) => r.id);
  assert.deepEqual([0, 1, 2].map((l) => want.some((r) => level(r) === l)), [true, true, true]);

  const ctx = ctxOf(fx);
  for (const input of [{ queueId: 'captures_waiting' }, { area: 'purchasing' }, { queueId: 'captures_waiting', grouping: 'by_kind' }]) {
    for (const limit of [1, 7, 20]) {
      const got = [];
      for (let cursor; ; ) {
        const r = attentionList(ctx, { ...input, limit, ...(input.grouping ? { section: 'do' } : {}), ...(cursor ? { cursor } : {}) });
        const page = input.grouping ? r.sections[0] : r;
        got.push(...page.items.map((i) => i.entityId));
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
      assert.deepEqual(got, order, `${JSON.stringify(input)}, pages of ${limit}`);
    }
  }
  const s = attentionSummary(ctx, { topLimit: 3 });
  assert.deepEqual(s.top.map((i) => i.entityId), order.slice(0, 3));
  assert.deepEqual(s.queues.find((q) => q.queueId === 'captures_waiting'), { ...s.queues.find((q) => q.queueId === 'captures_waiting'), count: 45, topUrgency: 'overdue' });
});
