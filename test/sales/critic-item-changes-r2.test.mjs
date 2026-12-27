// @ts-nocheck
/**
 * Non-author critic, round 2, of the item-change take by line id (61d4022a0, eff24b582; head d6771b486).
 * Every test asserts the RIGHT result. A `todo` test is a finding: it fails today and turns green with its repair.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { book as baseBook, confirmedOrder, AT } from './so-w0-support.mjs';

function book(opts) {
  const w = baseBook(opts);
  w.must('settings_set', { key: 'masterdata.drafts', value: 'hint', idempotencyKey: w.key('s0') });
  return w;
}
const item = (w, name, price) => {
  const r = w.must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  return r.item?.id ?? r.itemId;
};
const price = (w, itemId, p) => w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: p }, idempotencyKey: w.key('up') });
const fill = (itemId, extra = {}) => ({ itemId, fillFromItem: true, quantityMilli: 1000, ...extra });
const draft = (w, lines, type = 'invoice') =>
  w.must('create_document', { type, contactId: w.contactId, currency: 'CHF', lines, idempotencyKey: w.key('cd') }).document.id;
const lines = (w, documentId) => w.must('get_document', { documentId }).lines;
const hint = (w, documentId) => w.must('document_item_changes', { documentId });
const prices = (w, d) => lines(w, d).map((l) => l.unitPriceMinor);
const send = (l) => {
  const { lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, ...rest } = l;
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null && v !== undefined));
};
const rewrite = (w, documentId, next) => w.must('update_document', { documentId, patch: { lines: next }, idempotencyKey: w.key('ud') });
const total = (w, d) => w.must('get_document', { documentId: d }).document.totalMinor;

for (const type of ['invoice', 'quote', 'order']) {
  test(`${type}: twin lines at one price, a hand line between: only the named line is written, the answer names its id`, () => {
    const w = book();
    const a = item(w, 'Hocker', 12000);
    const d = draft(w, [fill(a), { description: 'Von Hand', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' }, fill(a)], type);
    price(w, a, 13000);
    const h = hint(w, d);
    const ids = lines(w, d).map((l) => l.id);
    assert.deepEqual(h.changes.map((c) => c.lineId), [ids[0], ids[2]]);
    const r = w.must('document_item_changes_apply', { documentId: d, version: h.version, positions: [3], idempotencyKey: w.key('ap') });
    assert.deepEqual(r.applied.map((c) => c.lineId), [ids[2]]);
    assert.deepEqual(prices(w, d), [12000, 12000, 13000]);
    assert.equal(total(w, d), 37000);
    assert.deepEqual(lines(w, d).map((l) => l.id), ids, 'the ids stay');
  });
}

for (const [name, change] of [
  ['removed', (ls) => ls.slice(1)],
  ['inserted', (ls) => [{ description: 'Neu', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }, ...ls]],
  ['reordered', (ls) => [...ls].reverse()],
]) {
  test(`a line ${name} between read and apply: the old version is refused and nothing is written; the new read lands right`, () => {
    const w = book();
    const [a, b, c] = [item(w, 'A', 10000), item(w, 'B', 10000), item(w, 'C', 10000)];
    const d = draft(w, [fill(a), fill(b), fill(c)]);
    price(w, b, 13000);
    const old = hint(w, d);
    rewrite(w, d, change(lines(w, d).map(send)));
    const before = prices(w, d);
    const r = w.run('document_item_changes_apply', { documentId: d, version: old.version, positions: [2], idempotencyKey: w.key('ap') });
    assert.equal(r.error, 'draft_changed');
    assert.deepEqual(prices(w, d), before);
    const h = hint(w, d);
    w.must('document_item_changes_apply', { documentId: d, version: h.version, idempotencyKey: w.key('ap') });
    for (const l of lines(w, d)) assert.equal(l.unitPriceMinor, l.itemId === b ? 13000 : l.itemId ? 10000 : 100);
  });
}

test('tenant: another workspace reaches neither the draft nor its lines', () => {
  const w = book();
  const other = book({ name: 'Andere GmbH', store: w.store, ids: w.ids });
  const a = item(w, 'A', 10000);
  const d = draft(w, [fill(a)]);
  price(w, a, 13000);
  const h = hint(w, d);
  assert.equal(other.run('document_item_changes', { documentId: d }).error, 'not_found');
  assert.equal(other.run('document_item_changes_apply', { documentId: d, version: h.version, idempotencyKey: 'x' }).error, 'not_found');
  assert.deepEqual(prices(w, d), [10000]);
});

test('replay writes once and names the same ids; the key with other arguments is refused', () => {
  const w = book();
  const [a, b] = [item(w, 'A', 10000), item(w, 'B', 10000)];
  const d = draft(w, [fill(a), fill(b)]);
  price(w, a, 13000);
  price(w, b, 14000);
  const h = hint(w, d);
  const input = { documentId: d, version: h.version, positions: [1], idempotencyKey: 'same' };
  const r = w.must('document_item_changes_apply', input);
  assert.deepEqual(w.must('document_item_changes_apply', input).applied, r.applied);
  assert.equal(w.run('document_item_changes_apply', { ...input, positions: [2] }).ok, false);
  assert.deepEqual(prices(w, d), [13000, 10000]);
});

test('two processes on one book take the same change at once: one writes, the other is refused draft_changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r2-'));
  try {
    const path = join(dir, 'book.sqlite');
    const w = book({ store: new SqliteStore({ clock: fixedClock(AT), location: path }) });
    const a = item(w, 'A', 10000);
    const d = draft(w, [fill(a), fill(a)]);
    price(w, a, 13000);
    const h = hint(w, d);
    const dist = pathToFileURL(join(process.cwd(), 'dist')).href;
    const code = `
      import { SqliteStore } from '${dist}/core/store/sqlite-store.js';
      import { fixedClock } from '${dist}/core/clock.js';
      import { getAction } from '${dist}/api/registry.js';
      const clock = fixedClock('${AT}');
      const store = new SqliteStore({ clock, location: ${JSON.stringify(path)} });
      let n = 0; const ids = { next: (p) => p + '_' + process.pid + '_' + (++n) };
      const r = getAction('document_item_changes_apply').run({ store, clock, ids, actor: 'user_1' }, { workspaceId: ${JSON.stringify(w.workspaceId)}, documentId: ${JSON.stringify(d)}, version: ${JSON.stringify(h.version)}, idempotencyKey: 'p' + process.pid });
      console.log(r.ok ? 'ok' : r.error);`;
    const one = () =>
      new Promise((res) => {
        const p = spawn(process.execPath, ['--input-type=module', '-e', code]);
        let out = '';
        p.stdout.on('data', (x) => (out += x));
        p.stderr.on('data', (x) => (out += x));
        p.on('close', () => res(out.trim().split('\n').at(-1)));
      });
    assert.deepEqual((await Promise.all([one(), one()])).sort(), ['draft_changed', 'ok']);
    assert.deepEqual(prices(w, d), [13000, 13000]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FINDING ids: an agent naming one line by its id only gets that line, or a refusal, never every line', () => {
  const w = book();
  const [a, b] = [item(w, 'A', 10000), item(w, 'B', 12000)];
  const d = draft(w, [fill(a), fill(b)]);
  price(w, a, 13000);
  price(w, b, 14000);
  const h = hint(w, d);
  const r = w.run('document_item_changes_apply', { documentId: d, version: h.version, lineIds: [h.changes[1].lineId], idempotencyKey: w.key('ap') });
  console.log('IDS', JSON.stringify(r), prices(w, d));
  assert.ok(r.ok === false || prices(w, d)[0] === 10000, `line A was written too: ${prices(w, d)}`);
});

test('FINDING ids: a position and an id that contradict each other are refused', () => {
  const w = book();
  const [a, b] = [item(w, 'A', 10000), item(w, 'B', 12000)];
  const d = draft(w, [fill(a), fill(b)]);
  price(w, a, 13000);
  price(w, b, 14000);
  const h = hint(w, d);
  const r = w.run('document_item_changes_apply', { documentId: d, version: h.version, positions: [1], lineIds: [h.changes[1].lineId], idempotencyKey: w.key('ap') });
  assert.equal(r.ok, false);
});

test('FINDING audit: a plain take of a price leaves a trace of the line, the old and the new price', () => {
  const w = book();
  const a = item(w, 'A', 10000);
  const d = draft(w, [fill(a)]);
  price(w, a, 13000);
  const h = hint(w, d);
  const n = () => w.store.db.prepare('SELECT entity_kind, entity_id, action FROM audit_log WHERE workspace_id = ?').all(w.workspaceId);
  const before = n().length;
  w.must('document_item_changes_apply', { documentId: d, version: h.version, idempotencyKey: w.key('ap') });
  const rows = n().slice(before);
  console.log('AUDIT take', JSON.stringify(rows));
  const b2 = n().length;
  rewrite(w, d, lines(w, d).map(send).map((l) => ({ ...l, unitPriceMinor: 9900 })));
  console.log('AUDIT update_document', JSON.stringify(n().slice(b2)));
  assert.ok(rows.some((r) => /10000.*13000/.test(r.action)));
});

test('FINDING aba: the price goes 100, 130, 100, 130: the version repeats, so a key made of the version replays and writes nothing', () => {
  const w = book();
  const a = item(w, 'A', 10000);
  const d = draft(w, [fill(a)]);
  const studioTake = () => {
    const h = hint(w, d);
    // The Studio's own key (ItemChangesHint.tsx): `dica-${documentId}-${version}`.
    return w.must('document_item_changes_apply', { documentId: d, version: h.version, positions: h.changes.map((c) => c.position), idempotencyKey: `dica-${d}-${h.version}` });
  };
  for (const p of [13000, 10000, 13000]) {
    price(w, a, p);
    const r = studioTake();
    assert.equal(r.applied[0].to, p);
    assert.equal(prices(w, d)[0], p, `the take answered ${p}, the draft holds ${prices(w, d)[0]}`);
  }
});

test('SIBLING order link: twin order lines, the invoice draft loses line 1 (ids sent): the link follows the line that stayed', () => {
  const w = book();
  const a = item(w, 'A', 10000);
  const o = confirmedOrder(w, [
    { itemId: a, description: 'A', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { itemId: a, description: 'A', quantityMilli: 5000, unitPriceMinor: 8000, taxCode: 'UST81' },
  ]);
  const inv = w.must('sales_order_invoice', { salesOrderId: o, idempotencyKey: w.key('soi') });
  const d = inv.invoiceId ?? inv.document?.id ?? inv.invoice?.id;
  const links = () => w.store.db.prepare('SELECT so_line_id, invoice_line_id, qty FROM so_line_invoice WHERE workspace_id = ?').all(w.workspaceId);
  const second = lines(w, d)[1];
  const was = links().find((l) => l.invoice_line_id === second.id).so_line_id;
  rewrite(w, d, [send(second)]);
  console.log('LINK', JSON.stringify({ was, now: links() }));
  assert.deepEqual(links().map((l) => l.so_line_id), [was]);
});
