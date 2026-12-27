/**
 * US-A11.38, the random proof of the account on the line (V7): two items, several lines of one item, filled lines, an item
 * swapped on a line, quantities, a rewrite without line ids, undo, redo, restore, the take of an item change, and the items
 * moved between accounts, off their account and back. The acts and the generator are the third critic's.
 *
 * The model knows nothing of the engine. It keeps one figure per line: the account the line's item had when it came onto
 * that line. A line that keeps its item keeps it, a rewrite keeps it by line, else by place, a take renews it, an undo, a redo and a
 * restore bring back the figures of the state they return to. The issue must ask exactly about the lines whose figure and
 * today's account lie in different Tätigkeiten. Invented data only (Velowerk Sihl).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';

import { velowerk } from './velowerk-world.mjs';

const mulberry = (a) => () => {
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let x = Math.imul(a ^ (a >>> 15), 1 | a);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
};
const ACTIVITY = { 3400: 'Reparatur', 3600: 'Reparatur', 3200: 'Handel' };
const ACCOUNTS = ['3400', '3600', '3200', null];
const DEFAULT = '3200';
const ACTS = ['note', 'qty_edit', 'qty_update', 'rewrite', 'rewrite', 'add', 'add', 'add_fill', 'dup_line', 'remove', 'swap', 'undo', 'undo', 'redo', 'restore', 'apply', 'move', 'move', 'move'];
const typed = (item) => ({ itemId: item, description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81' });

/** Close a book and let the event loop turn: hundreds of open books stood at some 9 GB by the end of one test. */
async function done(w) {
  w.store.close();
  await turn();
}

async function run(seed, setting = null, steps = 12) {
  const next = mulberry(seed * 7919 + 13);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const w = velowerk({}, { reparatur: ['3600'] });
  const db = w.store.db;
  w.do('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  if (setting !== null) w.do('settings_set', { key: 'invoices.draft_account_change', value: setting });
  const items = { X: w.item('3400'), Y: w.item('3200') };
  const name = Object.fromEntries(Object.entries(items).map(([k, v]) => [v, k]));
  const account = { X: '3400', Y: '3200' };
  const live = (itemId) => (itemId === null ? DEFAULT : (account[name[itemId]] ?? DEFAULT));
  const start = pick([[], ['X'], ['X', 'Y'], ['Y'], ['X', 'X']]);
  const id = w.do('create_document', {
    type: 'invoice',
    contactId: w.customer,
    supplyDate: '2026-05-17',
    lines: [{ description: 'Frei', quantityMilli: 1000, unitPriceMinor: 50_000, taxCode: 'UST81' }, ...start.map((k) => (next() < 0.3 ? { itemId: items[k], quantityMilli: 1000, fillFromItem: true } : typed(items[k])))],
  }).document.id;
  const lines = () => db.prepare('SELECT id, position, item_id AS itemId, quantity_milli AS q, unit_price_minor AS p, revenue_account_id AS ra FROM document_line WHERE document_id = ? ORDER BY position').all(id);
  const seqs = () => db.prepare('SELECT id, seq FROM document_revision WHERE document_id = ? ORDER BY seq').all(id);
  const shape = (l, withId) => ({ ...(withId && l.id ? { id: l.id } : {}), description: 'Arbeit', quantityMilli: l.q, unitPriceMinor: l.p, taxCode: 'UST81', ...(l.itemId ? { itemId: l.itemId } : {}) });
  const send = (list, withIds) => w.try('update_document', { documentId: id, patch: { lines: list.map((l) => l.raw ?? shape(l, withIds)) } });

  /** The model: line id to { item, meant }, and what it was at each revision. */
  let model = new Map(lines().map((l) => [l.id, { item: l.itemId, meant: live(l.itemId) }]));
  const at = new Map();
  const created = model;
  const log = [`start ${start}`];
  for (let step = 0; step < steps; step += 1) {
    const act = pick(ACTS);
    const now = lines();
    let r;
    let said = act;
    let back = null;
    let byPlace = false;
    let taken = [];
    if (act === 'note') r = w.try('update_document', { documentId: id, patch: { notes: `Notiz ${step}` } });
    else if (act === 'qty_edit') {
      const target = pick(now);
      r = w.try('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: target.id, fields: { quantityMilli: target.q + 1000 } }] });
    } else if (act === 'qty_update') r = send(now.map((l, i) => (i === 0 ? { ...l, q: l.q + 1000 } : l)), true);
    else if (act === 'rewrite') {
      r = send(now.map((l) => ({ ...l, q: l.q + 1000 })), false);
      byPlace = true;
    } else if (act === 'add') {
      const k = pick(['X', 'Y']);
      said += k;
      r = next() < 0.5 ? send([...now, { itemId: items[k], q: 1000, p: 300_000 }], true) : w.try('document_edit', { documentId: id, ops: [{ op: 'line_add', line: typed(items[k]) }] });
    } else if (act === 'add_fill') {
      const k = pick(['X', 'Y']);
      said += k;
      r = send([...now, { raw: { itemId: items[k], quantityMilli: 1000, fillFromItem: true } }], true);
    } else if (act === 'dup_line') {
      const target = now.find((l) => l.itemId !== null);
      if (target === undefined) continue;
      r = send([...now, { itemId: target.itemId, q: 2000, p: target.p }], true);
    } else if (act === 'remove') {
      if (now.length < 2) continue;
      r = w.try('document_edit', { documentId: id, ops: [{ op: 'line_remove', lineId: pick(now).id }] });
    } else if (act === 'swap') {
      const k = pick(['X', 'Y', null]);
      said += k;
      r = w.try('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: pick(now).id, fields: { itemId: k === null ? null : items[k], description: 'Arbeit', unitPriceMinor: 300_000, taxCode: 'UST81' } }] });
    } else if (act === 'undo' || act === 'redo') {
      const history = w.do('document_history', { documentId: id });
      const revisionId = act === 'undo' ? history.undoable : history.redoable;
      if (!revisionId) continue;
      const list = seqs();
      back = at.get(list[list.findIndex((s) => s.id === revisionId) - 1]?.id);
      r = w.try('document_undo', { documentId: id, revisionId });
    } else if (act === 'restore') {
      const history = w.do('document_history', { documentId: id, limit: 100 });
      if (history.revisions.length < 2) continue;
      const revisionId = pick(history.revisions).revisionId;
      back = at.get(revisionId);
      r = w.try('document_restore', { documentId: id, revisionId });
    } else if (act === 'apply') {
      const changes = w.do('document_item_changes', { documentId: id });
      if (changes.changes.length === 0) continue;
      taken = changes.changes.filter((c) => c.field === 'accountId').map((c) => c.position);
      r = w.try('document_item_changes_apply', { documentId: id, version: changes.version });
    } else {
      const k = pick(['X', 'Y']);
      account[k] = pick(ACCOUNTS);
      said = `${k}->${account[k]}`;
      r = w.do('update_item', { itemId: items[k], patch: { revenueAccountId: account[k] === null ? null : w.acc(account[k]) } });
    }
    log.push(r.ok ? said : `${said}!${r.error}`);
    if (r.ok) {
      if (back !== null) assert.ok(back !== undefined, `the model knows every revision. ${log.join(', ')}`);
      const from = back ?? model;
      const after = lines();
      // A rewrite without ids: a line sent exactly as a stored one stands is that line (D315); the others keep the figures
      // of their item in order.
      const stay = new Set(after.map((l) => l.id));
      const left = (itemId) => now.filter((l) => l.itemId === itemId && !stay.has(l.id)).map((l) => model.get(l.id));
      const queues = new Map(byPlace ? after.map((l) => [l.itemId, left(l.itemId)]) : []);
      model = new Map(
        after.map((l) => {
          const was = from.get(l.id) ?? (byPlace ? queues.get(l.itemId).shift() : undefined);
          const meant = was !== undefined && was.item === l.itemId && !taken.includes(l.position) ? was.meant : live(l.itemId);
          return [l.id, { item: l.itemId, meant }];
        }),
      );
    }
    const list = seqs();
    // The first change records the draft as it was created too.
    if (list.length > 0 && !at.has(list[0].id)) at.set(list[0].id, created);
    if (list.length > 0 && !at.has(list[list.length - 1].id)) at.set(list[list.length - 1].id, model);
  }
  const expected = lines().map((l) => ({ position: l.position, meant: model.get(l.id).meant, live: live(l.itemId) }));
  const moved = expected.filter((e) => e.meant !== e.live);
  const mustAsk = setting === 'ask' ? moved : setting === 'keep' ? [] : moved.filter((e) => ACTIVITY[e.meant] !== ACTIVITY[e.live]);
  const told = `seed ${seed} ${setting ?? 'default'}: ${log.join(', ')} | now ${JSON.stringify(account)}, model ${JSON.stringify(expected)}`;
  const r = w.try('issue_invoice', { invoiceId: id });
  if (mustAsk.length > 0) {
    assert.equal(r.ok, false, `issued without a question. ${told}`);
    assert.equal(r.error, 'draft_account_changed', told);
    assert.deepEqual(r.lines.map((l) => [l.position, l.draftAccount, l.itemAccount]), mustAsk.map((e) => [e.position, e.meant, e.live]), told);
    await done(w);
    return 'asked';
  }
  assert.equal(r.ok, true, `refused ${r.error} ${JSON.stringify(r.lines)}. ${told}`);
  const number = db.prepare('SELECT number FROM account WHERE id = ?');
  assert.deepEqual(lines().map((l) => number.get(l.ra).number), expected.map((e) => (setting === 'keep' ? e.meant : e.live)), told);
  await done(w);
  return 'issued';
}

test('120 random runs: the issue asks exactly about the lines whose account moved to another Tätigkeit since their item came onto them', async () => {
  const seen = { asked: 0, issued: 0 };
  for (let seed = 1; seed <= 90; seed += 1) seen[await run(seed)] += 1;
  for (let seed = 201; seed <= 230; seed += 1) seen[await run(seed, null, 25)] += 1;
  assert.ok(seen.asked >= 20 && seen.issued >= 20, `both outcomes are covered: ${JSON.stringify(seen)}`);
});

test('the same under the settings ask (40 runs) and keep (40 runs): ask asks about every line that differs, keep books every line on the account it was written with', async () => {
  const seen = { asked: 0, issued: 0 };
  for (let seed = 1; seed <= 40; seed += 1) seen[await run(seed, 'ask')] += 1;
  assert.ok(seen.asked >= 10 && seen.issued >= 10, JSON.stringify(seen));
  for (let seed = 1; seed <= 40; seed += 1) assert.equal(await run(seed, 'keep'), 'issued');
});

test('90 random drafts of one item (cost centres, growing discounts, a closed account), a rewrite without ids that drops lines: a line known by its content keeps its figure, one that could be another is asked about', async () => {
  const seen = { clear: 0, unclear: 0 };
  for (let seed = 1; seed <= 90; seed += 1) {
    const next = mulberry(seed * 104_729 + 7);
    const pick = (list) => list[Math.floor(next() * list.length)];
    // 3000 is Handel like 3200, so a stamp can differ from today's account without a question.
    const w = velowerk({}, { reparatur: ['3600'], handel: ['3000'] });
    const activity = { ...ACTIVITY, 3000: 'Handel' };
    const db = w.store.db;
    const item = w.item('3200');
    const centre = w.do('create_cost_center', { code: 'KS1', name: 'Werkstatt' }).costCenterId;
    // Two things a line may have that the match without ids does not read.
    const looks = [{}, { costCenterId: centre }, { discount: { amountMinor: 5_000 } }, { discount: { amountMinor: 5_000, grows: true } }];
    const plain = next() < 0.5 ? looks.slice(0, 2) : looks.slice(2);
    const line = (p) => ({ ...typed(item), unitPriceMinor: p, ...pick(plain) });
    const read = (id) => db.prepare('SELECT l.id, l.unit_price_minor AS p, a.number AS stamp FROM document_line l JOIN account a ON a.id = l.written_account_id WHERE l.document_id = ? ORDER BY l.position').all(id);
    let id;
    for (let n = 0; n < 4; n += 1) {
      w.do('update_item', { itemId: item, patch: { revenueAccountId: w.acc(pick(['3400', '3600', '3200', '3000'])) } });
      // Few prices, so that lines often read alike.
      const add = line(pick([100_000, 200_000]));
      if (id === undefined) id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [add] }).document.id;
      else w.do('update_document', { documentId: id, patch: { lines: [...read(id).map((l) => ({ ...line(l.p), id: l.id })), add] } });
    }
    const today = pick(['3400', '3200']);
    w.do('update_item', { itemId: item, patch: { revenueAccountId: w.acc(today) } });
    // 3600 is Reparatur like 3400: closed, no issue asks about it.
    const closed = next() < 0.4;
    if (closed) w.do('archive_account', { accountId: w.acc('3600') });
    const stored = read(id);
    const stay = stored.filter(() => next() < 0.6);
    if (stay.length === 0 || stay.length === stored.length) {
      await done(w);
      continue;
    }
    // Some of the lines that stay get a price no stored line has.
    const sent = stay.map((l) => (next() < 0.3 ? 300_000 : l.p));
    w.do('update_document', { documentId: id, patch: { lines: sent.map(line) } });
    const told = `seed ${seed}: ${JSON.stringify(stored.map((l) => [l.p, l.stamp]))} sent ${sent}, today ${today}, now ${JSON.stringify(read(id).map((l) => [l.p, l.stamp]))}`;
    const across = (stamp) => activity[stamp] !== activity[today] && !(closed && stamp === '3600');
    for (const p of new Set(sent)) {
      const now = read(id).filter((l) => l.p === p).map((l) => l.stamp);
      const same = stored.filter((l) => l.p === p).map((l) => l.stamp);
      if (same.length === now.length) {
        // As many as there were: each keeps its own.
        assert.deepEqual([...now].sort(), [...same].sort(), told);
        seen.clear += 1;
      } else if (same.length > now.length) {
        // Which of them is gone nobody can say: as many of the lines that stay are asked about as could be.
        assert.ok(now.filter(across).length >= Math.min(same.filter(across).length, now.length), told);
        seen.unclear += 1;
      }
    }
    // A line that reads like none takes a figure of those that are left, one that is asked about first.
    const left = stored.filter((l) => sent.filter((p) => p === l.p).length === 0).map((l) => l.stamp);
    if (left.some(across)) assert.ok(read(id).filter((l) => l.p === 300_000).every((l) => across(l.stamp)) || sent.filter((p) => p === 300_000).length === left.length, told);
    await done(w);
  }
  assert.ok(seen.clear >= 10 && seen.unclear >= 10, JSON.stringify(seen));
});
