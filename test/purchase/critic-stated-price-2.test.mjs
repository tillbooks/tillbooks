// @ts-nocheck: the critic's probes, kept as they were written.
/**
 * Non-author money critic, second look at the repair of the stated price, at e8317313f2 (report: critic21-report.md).
 * R-1 to R-3 were red on that head and are repaired; R-4, which the critic named without a probe, has the author's test at the end.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), people, papers, prices and rates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { enqueueDraftedAction, listDraftedActions } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import { keepPriceStatements, priceStatementsOf, standingWord } from '../../dist/core/purchase/priceStatement.js';
import { world } from './purchase-world.mjs';
const VAT = { taxCode: 'VST-M' };
const SELF = { priceStatement: { by: 'person' } };
const ANNA = { priceStatement: { by: 'person', who: 'Anna Muster, im Chat', on: '2026-07-14' } };
const OFFER = { priceStatement: { by: 'paper', ref: 'Offerte 2211', on: '2026-07-10' } };
function learning(name, settings = {}) {
  const s = world(`c21-${name}`, { factor: 1, price: 50_000, settings: { 'purchasing.learn_supplier_price': 'on_send', ...settings } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const ctx = (actor) => makeContext(s.deps.store, { workspaceId: s.workspaceId, actor, clock: s.deps.clock, ids: s.deps.ids, origin: { kind: 'host' } });
  const list = (sup = s.vendor) => s.all("SELECT currency AS c, price_rappen AS p, purchase_factor AS f FROM supplier_item_price WHERE source = 'learned' AND supplier_contact_id = ? ORDER BY rowid", sup).map((r) => `${r.c} ${r.p}${r.f ? '/' + r.f : ''}`);
  const send = (poId) => s.must('po_send', { poId });
  const reasons = (r) => r.learnedPricesSkipped.map((x) => x.reason);
  const file = (input, actor = 'agent', tool = 'po_upsert') => {
    const r = enqueueDraftedAction(ctx(actor), { actionTool: tool, payload: { workspaceId: s.workspaceId, idempotencyKey: s.k(), ...input } });
    const card = () => listDraftedActions(ctx('studio'), {}).actions.find((a) => a.actionId === r.actionId);
    return { r, card, run: () => s.run('approve_drafted_action', { actionId: r.actionId, idempotencyKey: s.k() }) };
  };
  const words = () => s.all('SELECT said_by b, unit_price_micro/10000 p, currency c, who, ref, own_seat o, purchase_factor f FROM po_price_statement ORDER BY rowid');
  return { s, ctx, list, send, reasons, file, words };
}
const line = (s, p, mark = OFFER, more = {}) => ({ itemId: s.item, qty: 4, unitPriceRappen: p, ...mark, ...VAT, ...more });

test('1250 random saves of up to four lines: the last claim on a price stands, and the same save again writes no row', () => {
  const w = learning('fuzz'); const { s } = w;
  let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const claims = [null, { by: 'nobody', who: null, ref: null, on: null }, { by: 'person', who: 'Anna Muster', ref: null, on: '2026-07-14' }, { by: 'paper', who: null, ref: 'O1', on: '2026-07-10' }, { by: 'person', who: 'Beat Beispiel', ref: null, on: '2026-07-13' }];
  const bad = { again: [], again3: [], last: [], younger: [] };
  const eq = (r, c) => r.said_by === c.by && r.who === c.who && r.ref === c.ref && r.said_on === c.on;
  for (let n = 0; n < 250; n += 1) {
    const poId = s.draft({ qty: 4, unitPriceRappen: 100 }, { currency: 'CHF' });
    const hist = [];
    for (let k = 0; k < 5; k += 1) {
      const actor = rnd(3) === 0 ? 'agent' : 'studio'; const c = w.ctx(actor);
      const lines = Array.from({ length: 1 + rnd(4) }, () => ({ price: { itemId: s.item, currency: 'CHF', unitPriceMicro: (1 + rnd(2)) * 1e6, priceUnit: 1, purchaseUnit: null, purchaseFactor: null }, claim: claims[rnd(5)], tillsOwn: false, agreed: false }));
      hist.push(actor + ':' + lines.map((l) => `${l.price.unitPriceMicro / 1e6}${l.claim ? l.claim.by[1] + (l.claim.who ?? '')[0] : '-'}`).join(' '));
      const save = () => s.deps.store.tx(() => keepPriceStatements(c, poId, lines, () => false));
      save();
      const rows = priceStatementsOf(c, poId);
      for (const p of [1e6, 2e6]) {
        const mine = lines.filter((l) => l.price.unitPriceMicro === p && l.claim);
        if (!mine.length) continue;
        const want = mine.at(-1).claim; const st = standingWord(rows, mine[0].price);
        if (want.by === 'nobody' ? st !== null : st === null || !eq(st, want)) bad.last.push(hist.join(' | '));
        if (want.by !== 'nobody') {
          const other = rows.filter((r) => r.unit_price_micro !== p).at(-1);
          if (other && other.said_by !== 'nobody' && !lines.some((l) => l.price.unitPriceMicro !== p) && other.seq > st.seq) bad.younger.push(hist.join(' | '));
        }
      }
      const n1 = rows.length; save(); const n2 = priceStatementsOf(c, poId).length; if (n2 !== n1) bad.again.push(`${n1}->${n2} ` + hist.join(' | '));
      save(); const n3 = priceStatementsOf(c, poId).length; if (n3 !== n2) bad.again3.push(hist.join(' | '));
    }
  }
  assert.deepEqual(bad, { again: [], again3: [], last: [], younger: [] });
});


test('R-1 with `own`, a «nobody» of an agent does not take the word of a person back', () => {
  const { s, send, reasons, list } = learning('r1', { 'purchasing.learn_price_word': 'own' });
  const poId = s.draft({ qty: 4, unitPriceRappen: 48_000, ...SELF }, { currency: 'CHF' });
  assert.equal(s.run('po_upsert', { poId, lines: [line(s, 48_000, { priceStatement: { by: 'nobody' } })], idempotencyKey: s.k() }, 'agent').ok, true);
  assert.deepEqual([reasons(send(poId)), list()], [[], ['CHF 48000']]);
});

test('R-2 with learning off, an offer named in full whose day does not read is said, not dropped without a word', () => {
  const { s, words } = learning('r2', { 'purchasing.learn_supplier_price': 'off', 'purchasing.po_import': 'on' });
  const csv = 'Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte;Offerte vom\nA-1;Muster Teile AG;Kabelbinder;4;450,00;CHF;VST-M;OF-77;gestern\n';
  const seen = s.read('po_import', { csv });
  const r = s.run('po_import', { csv, mode: 'apply', idempotencyKey: s.k() });
  assert.deepEqual([r.ok, words()], [true, []], 'the row goes in without a word');
  assert.ok((seen.warnings ?? r.warnings ?? []).length > 0, 'neither the preview nor the import says that the offer was not kept');
});

test('R-3 two claims, another price in between, the two claims again: one save settles it', () => {
  const { s, words } = learning('r3');
  const both = [line(s, 48_000, ANNA), line(s, 48_000, OFFER)];
  const { poId } = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: both });
  s.must('po_upsert', { poId, lines: [line(s, 47_000, ANNA)] });
  s.must('po_upsert', { poId, lines: both });
  const settled = words().length;
  s.must('po_upsert', { poId, lines: both });
  assert.equal(words().length, settled);
});

test('an agent\'s file names the currency, also through a released Vorschlag', () => {
  const { s, file, words } = learning('file', { 'purchasing.po_import': 'on' });
  const csv = (/** @type {string} */ cur) => `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte;Offerte vom\nA-1;Muster Teile AG;Kabelbinder;4;450,00;${cur};VST-M;OF-77;10.07.2026\n`;
  assert.equal(file({ csv: csv(''), mode: 'apply' }, 'agent', 'po_import').run().ok, false);
  assert.equal(words().length, 0);
  assert.equal(file({ csv: csv('CHF'), mode: 'apply' }, 'agent', 'po_import').run().ok, true);
  assert.deepEqual(words().map((w) => [w.b, w.c, w.p, w.o]), [['paper', 'CHF', 45_000, 0]]);
});

test('a price that ends today still counts as newer, one that ended yesterday does not', () => {
  for (const [to, want] of [['2026-07-20', []], ['2026-07-19', ['CHF 48000']]]) {
    const { s, send, list } = learning(`ends-${to}`, { 'purchasing.price_valid_to': 'on' });
    s.deps.clock = { now: () => '2026-07-20T09:00:00.000Z' };
    s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, valid_to, created_at) VALUES ('aktion', ?, ?, ?, 45000, 'CHF', '2026-07-12', ?, '2026-07-01T09:00:00.000Z')").run(s.workspaceId, s.vendor, s.item, to);
    send(s.draft({ qty: 4, unitPriceRappen: 48_000, ...OFFER }, { currency: 'CHF' }));
    assert.deepEqual(list(), want, String(to));
  }
});

test('R-4 the card claims no price that a later line of the same call takes back', () => {
  const { s, file, words } = learning('r4');
  const f = file({ supplierContactId: s.vendor, currency: 'CHF', lines: [line(s, 51_000), line(s, 52_000), line(s, 51_000, { priceStatement: { by: 'nobody' } })] });
  assert.deepEqual((f.card().taughtPrices ?? []).map((t) => t.unitPriceMicro / 10_000), [52_000]);
  assert.equal(f.run().ok, true);
  assert.deepEqual(words().map((w) => [w.b, w.p]), [['paper', 52_000]]);
  // Said again after it, the word stands, on the card as in the order.
  const again = file({ supplierContactId: s.vendor, currency: 'CHF', lines: [line(s, 51_000, { priceStatement: { by: 'nobody' } }), line(s, 51_000)] });
  assert.deepEqual((again.card().taughtPrices ?? []).map((t) => t.unitPriceMicro / 10_000), [51_000]);
});

test('B-3 of the next look: with `own` a person takes the word back although an agent did before; the same save again writes no row', () => {
  // Kept under `named` too: the setting may change before the order is sent.
  for (const word of ['own', 'named']) {
    const { s, list, send, words } = learning(`back-${word}`, { 'purchasing.learn_price_word': word });
    const { poId } = s.must('po_upsert', { supplierContactId: s.vendor, currency: 'CHF', lines: [line(s, 48_000, SELF)] });
    const nobody = { poId, currency: 'CHF', lines: [line(s, 48_000, { priceStatement: { by: 'nobody' } })] };
    assert.equal(s.run('po_upsert', { ...nobody, idempotencyKey: s.k() }, 'agent').ok, true);
    s.must('po_upsert', nobody); s.must('po_upsert', nobody);
    assert.deepEqual(words().map((r) => [r.b, r.o]), [['person', 1], ['nobody', 0], ['nobody', 1]], word);
    send(poId);
    assert.deepEqual(list(), [], word);
  }
});

test('m-4: an offer number that is too long is named as the offer, not as its day', () => {
  const { s } = learning('long', { 'purchasing.learn_supplier_price': 'off', 'purchasing.po_import': 'on' });
  const csv = `Bestellung;Lieferant;Artikel;Menge;Preis;Währung;MWST-Code;Offerte;Offerte vom\nA-1;Muster Teile AG;Kabelbinder;4;450,00;CHF;VST-M;${'O'.repeat(101)};10.07.2026\n`;
  assert.deepEqual(s.read('po_import', { csv }).warnings.map((w) => w.field), ['offer']);
});
