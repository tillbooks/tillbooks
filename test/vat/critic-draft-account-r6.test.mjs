/**
 * Round 6 of the independent check of V7 (US-A11.38, commit 09d149351 with 53c677ea5). Report: docs/critics/draft-account-r6.md.
 * A test named PINNED was red until its repair. CONFIRMED tests are green. All data invented (Velowerk Sihl: Reparatur 5,3 % on 3400
 * and 3600, Handel 2,1 % on 3200 and 3000).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { velowerk, H1 } from './velowerk-world.mjs';

const typed = (item, net = 300_000, more = {}) => ({ ...(item === null ? {} : { itemId: item }), description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode: 'UST81', ...more });

function world(settings = {}, w = velowerk({}, { reparatur: ['3600'], handel: ['3000'] })) {
  for (const [key, value] of Object.entries(settings)) w.do('settings_set', { key, value });
  const db = w.store.db;
  const number = (id) => (id === null ? null : db.prepare('SELECT number FROM account WHERE id = ?').get(id).number);
  let n = 0;
  const t = {
    w,
    db,
    move: (item, to) => w.do('update_item', { itemId: item, patch: { revenueAccountId: w.acc(to) } }),
    draft: (lines) => w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines }).document.id,
    lines: (id) => db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id),
    stamps: (id) => t.lines(id).map((l) => number(l.written_account_id)),
    send: (id, lines) => w.do('update_document', { documentId: id, patch: { lines } }),
    kept: (id) => t.lines(id).map((l) => typed(l.item_id, l.unit_price_minor, { id: l.id })),
    booked: (id) => t.lines(id).map((l) => number(l.revenue_account_id)),
    agent: (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `r6-${(n += 1)}`, ...input }, w.deps('agent')).body,
    set: (id, fields, at = 0) => w.do('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: t.lines(id)[at].id, fields }] }),
    swap: (id, item) => t.set(id, { itemId: item, description: 'Arbeit', unitPriceMinor: 300_000, taxCode: 'UST81' }),
    history: (id) => w.do('document_history', { documentId: id, limit: 100 }),
    undo: (id, field = 'undoable') => w.do('document_undo', { documentId: id, revisionId: t.history(id)[field] }),
    mustAsk: (id) => {
      const r = w.try('issue_invoice', { invoiceId: id });
      assert.equal(r.error, 'draft_account_changed', `issued without a question on ${r.ok ? t.booked(id) : r.error}, the half-year owes ${r.ok ? w.payable(H1) : '-'}`);
      return r.lines.map((l) => [l.position, l.draftAccount, l.itemAccount]);
    },
    /** Line by line on another account: [[account, net], ...], then the item to `today`. */
    build: (item, steps, today) => {
      let id;
      for (const [account, net] of steps) {
        t.move(item, account);
        if (id === undefined) id = t.draft([typed(item, net)]);
        else t.send(id, [...t.kept(id), typed(item, net)]);
      }
      t.move(item, today);
      return id;
    },
  };
  return t;
}


const FIRST = [[1, '3400', '3200']];
const net = (item, more = {}) => typed(item, 300_000, more);

/** An invoice drafted from an order whose two lines read alike: line 1 written on `first`, line 2 on `second`, the item today on `today`. */
function fromOrder(t, first, second, today) {
  const item = t.w.item('3200');
  t.move(item, first);
  const salesOrderId = t.w.do('sales_order_create', { contactId: t.w.customer, lines: [net(item)] }).salesOrder.id;
  const soLines = () => t.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(salesOrderId).map((l) => l.id);
  t.move(item, second);
  t.w.do('sales_order_update', { salesOrderId, lines: [{ soLineId: soLines()[0] }, net(item)] });
  t.move(item, today);
  t.w.do('sales_order_confirm', { salesOrderId });
  const id = t.w.do('sales_order_invoice', { salesOrderId }).invoiceId;
  assert.deepEqual(t.stamps(id), [first, second]);
  return { id, item, soLines: soLines() };
}

test('PINNED 1 (low, repaired since): a line that names its order line (soLineId) is asked about for another order line that is gone, though nobody doubts which one it is', () => {
  // Under `keep` nobody is asked: 171.88 is owed for a line that was always Handel (68.10).
  const t = world({ 'invoices.draft_account_change': 'keep' });
  const { id, item, soLines } = fromOrder(t, '3200', '3400', '3200');
  t.send(id, [net(item, { soLineId: soLines[0] })]);
  t.w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual([t.booked(id), t.w.payable(H1)], [['3200'], 6_810]);
});

test('CONFIRMED: a named order line whose own account moved is asked about, alone or beside the other', () => {
  for (const at of [0, 1]) {
    const t = world();
    const { id, item, soLines } = fromOrder(t, ...(at === 0 ? ['3400', '3200'] : ['3200', '3400']), '3200');
    t.send(id, [net(item, { soLineId: soLines[at] })]);
    assert.deepEqual(t.mustAsk(id), FIRST);
    // Without a name the engine does not guess at all, and writes nothing.
    const u = world();
    const o = fromOrder(u, '3200', '3400', '3200');
    const before = JSON.stringify(u.lines(o.id));
    assert.equal(u.w.try('update_document', { documentId: o.id, patch: { lines: [net(o.item)] } }).error, 'line_ids_needed');
    assert.equal(JSON.stringify(u.lines(o.id)), before);
  }
});

test('CONFIRMED: two quote lines that read alike, documents.quote_line_without_id = allow: the one that stays is asked about; under refuse nothing is written', () => {
  for (const mode of ['allow', 'refuse']) {
    const t = world({ 'documents.quote_line_without_id': mode });
    const item = t.w.item('3200');
    const quote = t.w.do('create_document', { type: 'quote', contactId: t.w.customer, supplyDate: '2026-05-17', lines: [net(item)] }).document.id;
    t.move(item, '3400');
    t.send(quote, [{ ...net(item), id: t.lines(quote)[0].id }, net(item)]);
    t.move(item, '3200');
    for (const to of ['issued', 'sent']) t.w.do('transition_document', { documentId: quote, to });
    t.w.do('quotes_accept', { quoteId: quote });
    const id = t.w.do('convert_document', { documentId: quote, toType: 'invoice' }).document.id;
    assert.deepEqual(t.stamps(id), ['3200', '3400']);
    const r = t.w.try('update_document', { documentId: id, patch: { lines: [net(item)] } });
    if (mode === 'refuse') {
      assert.deepEqual([r.error, t.stamps(id)], ['line_ids_needed', ['3200', '3400']]);
      continue;
    }
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(t.mustAsk(id), FIRST);
  }
});

test('CONFIRMED: copies of one id, id null and equal counts beside a line that differs only in its cost centre: no move is lost', () => {
  for (const [what, make] of [
    ['one id twice', (item, a, b, ids) => [{ ...net(item, a), id: ids[0] }, { ...net(item, a), id: ids[0] }]],
    ['id null beside one without an id', (item, a, b) => [net(item, b), { ...net(item, b), id: null }]],
    ['one alike, one repriced', (item, a, b) => [net(item, b), typed(item, 310_000, a)]],
    ['the order turned', (item, a, b) => [net(item, b), net(item, a)]],
    ['one alike, two repriced', (item, a, b) => [net(item, b), typed(item, 310_000, a), typed(item, 320_000, a)]],
  ]) {
    const t = world();
    const item = t.w.item('3200');
    const [a, b] = ['KS1', 'KS2'].map((code) => ({ costCenterId: t.w.do('create_cost_center', { code, name: code }).costCenterId }));
    const id = t.draft([net(item, a)]);
    t.move(item, '3400');
    t.send(id, [...t.kept(id), net(item, b)]);
    t.move(item, '3200');
    const r = t.w.try('update_document', { documentId: id, patch: { lines: make(item, a, b, t.lines(id).map((l) => l.id)) } });
    if (!r.ok) {
      // A repeated id may be refused, and then nothing is written.
      assert.deepEqual([what, t.stamps(id)], ['one id twice', ['3200', '3400']], JSON.stringify(r));
      continue;
    }
    assert.ok(t.stamps(id).includes('3400'), `${what}: ${t.stamps(id)}`);
    assert.equal(t.w.try('issue_invoice', { invoiceId: id }).error, 'draft_account_changed', what);
  }
});

test('CONFIRMED: harmless edits of two lines that read alike raise no question on a line sent with its id', () => {
  const t = world();
  const item = t.w.item('3200');
  const id = t.build(item, [['3200', 300_000], ['3400', 300_000]], '3200');
  const [first] = t.kept(id);
  t.send(id, [{ ...first, quantityMilli: 2000 }]);
  assert.deepEqual(t.stamps(id), ['3200']);
  t.w.do('issue_invoice', { invoiceId: id });
});

/** A draft whose last act is a restore that brought only the stamp back. */
function stampOnly(t) {
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.swap(id, t.w.item('3600'));
  t.move(item, '3200');
  t.swap(id, item);
  assert.deepEqual(t.stamps(id), ['3200']);
  const born = t.history(id).revisions.at(-1).revisionId;
  const total = t.history(id).total;
  const restored = t.w.do('document_restore', { documentId: id, revisionId: born });
  return { item, id, born, total, restored };
}

test('CONFIRMED: the entry of a stamp-only restore: written once, on top of the undo, undone and redone with the stamp, and the steps below it stay reachable', () => {
  const t = world();
  const { id, born, total, restored } = stampOnly(t);
  let h = t.history(id);
  assert.deepEqual([h.total, h.undoable, h.redoable, h.revisions[0].act, h.revisions[0].changes], [total + 1, restored.revisionId, null, 'restore', []]);
  assert.equal(t.w.do('document_restore', { documentId: id, revisionId: born }).revisionId, null);
  assert.equal(t.history(id).total, total + 1);
  for (let round = 0; round < 3; round += 1) {
    t.undo(id);
    assert.deepEqual(t.stamps(id), ['3200']);
    h = t.history(id);
    assert.notEqual(h.undoable, null);
    assert.notEqual(h.redoable, null);
    t.undo(id, 'redoable');
    assert.deepEqual(t.stamps(id), ['3400']);
    assert.equal(t.history(id).undoable, restored.revisionId);
  }
  // All the way down and all the way up again.
  const seen = [];
  while (t.history(id).undoable !== null) seen.push((t.undo(id), t.stamps(id)[0]));
  assert.deepEqual(seen, ['3200', '3600', '3400']);
  const up = [];
  while (t.history(id).redoable !== null) up.push((t.undo(id, 'redoable'), t.stamps(id)[0]));
  assert.deepEqual(up, ['3600', '3200', '3400']);
  h = t.history(id);
  assert.equal(h.revisions.length, h.total);
  assert.deepEqual(t.w.do('document_history', { documentId: id, limit: 2 }).revisions, h.revisions.slice(0, 2));
  assert.deepEqual(t.mustAsk(id), FIRST);
});

test('CONFIRMED: writing on after a stamp-only restore does not fold into the entry before it, and every state keeps its stamp', () => {
  const t = world();
  const { id, total } = stampOnly(t);
  t.set(id, { description: 'Arbeit am' });
  t.set(id, { description: 'Arbeit am Rad' });
  // The two texts fold into one step, behind the restore.
  assert.equal(t.history(id).total, total + 2);
  t.undo(id);
  assert.deepEqual([t.lines(id)[0].description, t.stamps(id)], ['Arbeit', ['3400']]);
  t.undo(id);
  assert.deepEqual(t.stamps(id), ['3200']);
});

test('CONFIRMED: a stamp-only restore after the customer was merged: one entry, the survivor stays, the undo steps over the merge', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.swap(id, t.w.item('3600'));
  t.move(item, '3200');
  t.swap(id, item);
  const born = t.history(id).revisions.at(-1).revisionId;
  const survivor = t.w.do('create_contact', { partyRole: 'customer', name: 'Kundin Muster Holding AG' }).contact.id;
  const merged = t.w.try('contacts_merge', { sourceId: t.w.customer, targetId: survivor });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  const contact = () => t.db.prepare('SELECT contact_id AS c FROM document WHERE id = ?').get(id).c;
  t.w.do('document_restore', { documentId: id, revisionId: born });
  assert.deepEqual([t.stamps(id), contact()], [['3400'], survivor]);
  const total = t.history(id).total;
  assert.equal(t.w.do('document_restore', { documentId: id, revisionId: born }).revisionId, null);
  assert.equal(t.history(id).total, total);
  t.undo(id);
  assert.deepEqual([t.stamps(id), contact()], [['3200'], survivor]);
  t.undo(id);
  assert.deepEqual([t.stamps(id), contact()], [['3600'], survivor]);
  t.undo(id, 'redoable');
  t.undo(id, 'redoable');
  assert.deepEqual([t.stamps(id), contact()], [['3400'], survivor]);
  assert.deepEqual(t.mustAsk(id), FIRST);
});

test('CONFIRMED: a restore refused at the issued document writes nothing; an issue after a stamp-only restore books once', () => {
  const t = world();
  const { id, born } = stampOnly(t);
  t.w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.equal(t.w.payable(H1), 17_188);
  const rows = () => JSON.stringify([t.lines(id), t.history(id)]);
  const before = rows();
  assert.equal(t.w.try('document_restore', { documentId: id, revisionId: born }).ok, false);
  assert.equal(rows(), before);
});

test('CONFIRMED: the thrown human_only: nothing written in any table but the log of agent calls, the person uses the same key, both replays are answered and write nothing', () => {
  const t = world({ 'masterdata.drafts': 'hint' });
  const item = t.w.item('3400');
  const id = t.draft([{ itemId: item, quantityMilli: 1000, fillFromItem: true }]);
  t.w.do('update_item', { itemId: item, patch: { revenueAccountId: t.w.acc('3200'), defaultUnitPriceMinor: 120_000 } });
  const { version } = t.w.do('document_item_changes', { documentId: id });
  const take = { documentId: id, version, idempotencyKey: 'r6-one-key' };
  const tables = t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE '%VIRTUAL%' AND name NOT IN ('agent_call', 'agent_session', 'agent_turn') ORDER BY name").all().map((x) => x.name);
  const all = () => Object.fromEntries(tables.map((n) => [n, JSON.stringify(t.db.prepare(`SELECT * FROM "${n}"`).all())]));
  const changed = (a, b) => tables.filter((n) => a[n] !== b[n]);
  const before = all();
  for (let n = 0; n < 2; n += 1) assert.equal(t.agent('document_item_changes_apply', take).error, 'human_only');
  assert.deepEqual(changed(before, all()), []);
  assert.equal(t.w.try('document_item_changes_apply', take).ok, true);
  assert.deepEqual([t.stamps(id), t.lines(id)[0].unit_price_minor], [['3200'], 120_000]);
  const done = all();
  assert.equal(t.w.try('document_item_changes_apply', take).ok, true);
  assert.equal(t.agent('document_item_changes_apply', take).ok, true);
  assert.deepEqual(changed(done, all()), []);
  t.undo(id);
  assert.deepEqual([t.stamps(id), t.lines(id)[0].unit_price_minor], [['3400'], 100_000]);
});

test('CONFIRMED: the version of an order leaves the stamp out and nothing else: a price, a text or another line is order_changed, and the stamp a stale change meets is the one that is asked about', () => {
  const t = world();
  const item = t.w.item('3400');
  const salesOrderId = t.w.do('sales_order_create', { contactId: t.w.customer, lines: [net(item)] }).salesOrder.id;
  const row = () => t.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ?').get(salesOrderId);
  const version = () => { const r = t.w.do('sales_order_get', { salesOrderId }); return r.version ?? r.salesOrder.version; };
  const read = version();
  assert.equal(typeof read, 'string');
  // Only the stamp differs: the same version.
  t.db.prepare('UPDATE so_line SET written_account_id = ? WHERE id = ?').run(t.w.acc('3600'), row().id);
  assert.equal(version(), read);
  t.db.prepare('UPDATE so_line SET written_account_id = ? WHERE id = ?').run(t.w.acc('3400'), row().id);
  // A rewrite is another line, whatever it says.
  t.w.do('sales_order_update', { salesOrderId, lines: [net(item)] });
  assert.equal(t.w.try('sales_order_update', { salesOrderId, expectedVersion: read, notes: 'alt' }).error, 'order_changed');
  t.move(item, '3200');
  t.w.do('sales_order_confirm', { salesOrderId, expectedVersion: version() });
  assert.deepEqual(t.mustAsk(t.w.do('sales_order_invoice', { salesOrderId }).invoiceId), FIRST);
});

test('CONFIRMED: closed accounts: a live move wins over a closed one in either order; with closed ones alone nothing is asked and today books', () => {
  for (const [steps, asks] of [
    [[['3600', 50_000], ['3400', 60_000]], true],
    [[['3400', 50_000], ['3600', 60_000]], true],
    [[['3600', 50_000], ['3200', 60_000]], false],
    [[['3600', 50_000], ['3600', 60_000]], false],
  ]) {
    const t = world();
    const item = t.w.item('3400');
    const id = t.build(item, steps, '3200');
    t.w.do('archive_account', { accountId: t.w.acc('3600') });
    t.send(id, [typed(item, 310_000)]);
    if (asks) assert.deepEqual(t.mustAsk(id), FIRST);
    else {
      t.w.do('issue_invoice', { invoiceId: id });
      assert.deepEqual(t.booked(id), ['3200']);
    }
  }
});
