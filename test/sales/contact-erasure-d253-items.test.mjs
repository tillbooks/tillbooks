// @ts-nocheck
// D253 items 8, 9 and 10 (the contact erasure), ported from the parked branch `claude/d253-masked-copy-rebuild`
// (c5ae4d74f) onto the D259 develop:
//   - item 8, `contacts.erasure_pos_buyer_retention`: `legal_threshold` (default) keeps a counter-sale buyer's name,
//     address and GwG record only on a cash deal above the GwG threshold (CHF 100'000, GwG Art. 8a Abs. 1; CHF 15'000
//     for precious metals and gemstones, Art. 8a Abs. 2bis; the tranches of one deal added up, Abs. 3; documented
//     under Art. 7), `configured_limit` against the book's own cash.gwg_limit_minor, `all_buyer_sales` on every sale
//     (before D253). A smaller sale loses them and keeps only its deal reference. A void follows the sale it voids.
//   - item 9: the frozen till receipt of a sale that loses its buyer (and every reprint of it) shows
//     "Kunde (anonymisiert)" in place of the buyer; amounts, VAT and the receipt number stay. The address a receipt
//     was e-mailed to goes, like `document.sent_to_email`.
//   - item 10: the IBAN history keeps an IBAN only behind a generated pain.001 file; every other IBAN goes.
// The money columns and every other column of the append-only rows stay, and every guard is back afterwards.
// Synthetic by construction: invented names and addresses, the SIX sample IBANs.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { ERASURE_BLANKED_FIELDS, ERASURE_RETAINED_FIELDS } from '../../dist/core/sales/contactMerge.js';
import { posWorld } from '../cash/pos-support.mjs';

const AT = '2026-10-01T08:00:00.000Z';
const PAID_IBAN = 'CH9300762011623852957';
const OLD_IBAN = 'CH5604835012345678009';
const BUYER = 'Ottilie Zwyssig';
const ADDRESS = 'Zwyssigweg 4, 9999 Erfunden';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res).slice(0, 600)}`);
  return res;
}

/** Insert a row with every NOT NULL column filled (an enum's first literal, a time, a 1), then `values`. */
function insertRow(db, table, values) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
  const names = Object.keys(values);
  const vals = Object.values(values);
  for (const c of db.pragma(`table_info("${table}")`)) {
    if (names.includes(c.name) || !c.notnull || c.dflt_value !== null) continue;
    const literal = new RegExp(`CHECK\\s*\\(\\s*"?${c.name}"?\\s+IN\\s*\\(\\s*'([^']+)'`, 'i').exec(sql)?.[1];
    names.push(c.name);
    vals.push(literal ?? (/INT|REAL/i.test(c.type) ? 1 : c.name.endsWith('_at') || c.name === 'date' ? AT : `${table}-${c.name}`));
  }
  db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...vals);
}

/**
 * A shop with the GwG check on and five cash sales to one buyer (through the real verbs, so the receipts are the
 * engine's own): a small one, one above CHF 100'000, two tranches of one deal that together pass it, a mid-size one;
 * a reprint of the small receipt, a voided mid-size sale and a void of the big one.
 */
function shop(opts = {}) {
  const t = posWorld();
  t.set('cash.gwg_warning', 'on');
  if (opts.dealerKind !== undefined) t.set('cash.gwg_dealer_kind', opts.dealerKind);
  const buyer = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
  const up = (name) => must(t.c('files_upload', { title: name, filename: `${name}.pdf`, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), idempotencyKey: `f-${name}` }), name);
  const fid = (r) => r.file?.id ?? r.fileId ?? r.id;
  const docs = () => ({ idCopyFileId: fid(up(`ausweis-${Math.random()}`)), beneficialOwnerFileId: fid(up(`formular-${Math.random()}`)) });
  const sale = (key, cashMinor, gwg = {}) =>
    must(
      t.c('pos_sale_post', {
        lines: [{ description: 'Ladeneinrichtung Massivholz', unitPriceMinor: cashMinor }],
        tenders: [{ tender: 'cash', amountMinor: cashMinor }],
        contactId: buyer,
        buyerName: BUYER,
        buyerAddress: ADDRESS,
        gwg,
        idempotencyKey: key,
      }),
      key,
    ).sale.saleId;
  const limit = opts.dealerKind === 'precious_metals' ? 1_500_000 : 10_000_000;
  const ids = {
    small: sale('small', 40_000),
    big: sale('big', limit + 2_000_000, { dealRef: 'Umbau Nord', ...docs() }),
    trancheA: sale('trancheA', Math.round(limit * 0.6), { dealRef: 'Ladenbau 7' }),
    trancheB: sale('trancheB', Math.round(limit * 0.5), { dealRef: 'Ladenbau 7', ...docs() }),
    midSize: sale('midSize', 500_000, { dealRef: `${BUYER} Einzelstück` }),
  };
  must(t.c('pos_receipt_reprint', { saleId: ids.small, idempotencyKey: 'reprint' }), 'reprint');
  ids.voidMid = must(t.c('pos_sale_void', { saleId: ids.midSize, reason: 'Fehlbuchung', idempotencyKey: 'void-mid' }), 'void mid').sale.saleId;
  ids.voidBig = must(t.c('pos_sale_void', { saleId: ids.big, reason: 'Fehlbuchung', idempotencyKey: 'void-big' }), 'void big').sale.saleId;
  const db = t.deps.store.db;
  // The receipt e-mail log (append-only), as `pos_receipt_email` writes it.
  db.pragma('foreign_keys = OFF');
  for (const k of ['small', 'big']) insertRow(db, 'pos_receipt_email', { id: `mail-${k}`, workspace_id: t.workspaceId, sale_id: ids[k], recipient: 'ottilie@example.ch', outcome: 'sent', created_at: AT, created_by: 'studio' });
  db.pragma('foreign_keys = ON');
  if (opts.mode !== undefined) t.set('contacts.erasure_pos_buyer_retention', opts.mode);
  if (opts.bookLimit !== undefined) t.set('cash.gwg_limit_minor', opts.bookLimit);
  return { ...t, db, buyer, ids };
}

const saleOf = (db, id) => ({ ...db.prepare('SELECT buyer_name, buyer_address, gwg_json, cash_kept_minor, total_minor, receipt_label FROM pos_sale WHERE id = ?').get(id) });
const receiptsOf = (db, saleId) => db.prepare('SELECT kind, text FROM pos_receipt WHERE sale_id = ? ORDER BY rowid').all(saleId).map((r) => ({ ...r }));
const erase = (t) => must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase' }), 'erase');

test('the D253 columns are classified: retained under a condition, with a reason', () => {
  const declared = (list) => new Set(list.flatMap((f) => f.columns.map((c) => `${f.table}.${c}`)));
  const blanked = declared(ERASURE_BLANKED_FIELDS);
  const retained = declared(ERASURE_RETAINED_FIELDS);
  for (const k of ['pos_sale.buyer_name', 'pos_sale.buyer_address', 'pos_sale.gwg_json', 'pos_receipt.text', 'creditor_bank_profile_change.old_iban', 'creditor_bank_profile_change.new_iban']) {
    assert.ok(retained.has(k), `${k} is retained with a reason`);
  }
  for (const k of ['creditor_bank_profile.pending_iban', 'pos_receipt_email.recipient']) assert.ok(blanked.has(k), `${k} is erased`);
  for (const f of ERASURE_RETAINED_FIELDS.filter((x) => ['pos_sale', 'pos_receipt', 'creditor_bank_profile_change'].includes(x.table))) {
    assert.equal(typeof f.onlyWhen, 'string', `${f.table}: the condition is stated`);
  }
  const reason = ERASURE_RETAINED_FIELDS.find((f) => f.table === 'pos_sale').reason;
  assert.match(reason, /GwG/);
});

test('item 8: the setting is registered, human-only, legal_threshold by default, and cites the right paragraphs', () => {
  const def = settingDef('contacts.erasure_pos_buyer_retention');
  assert.deepEqual(def.schema.values, ['legal_threshold', 'configured_limit', 'all_buyer_sales']);
  assert.equal(def.default, 'legal_threshold');
  assert.equal(def.humanOnly, true);
  for (const text of [def.description.en, def.description['de-CH']]) {
    assert.match(text, /Abs\. 2bis/, 'the precious-metals threshold is GwG Art. 8a Abs. 2bis');
    assert.doesNotMatch(text, /4bis/);
  }
});

const ALL = ['small', 'big', 'trancheA', 'trancheB', 'midSize', 'voidMid', 'voidBig'];
for (const [mode, kept, bookLimit] of [
  [undefined, ['big', 'trancheA', 'trancheB', 'voidBig'], undefined],
  // The book's own limit CHF 1'000: every sale above it keeps its buyer, the small one (CHF 400) does not.
  ['configured_limit', ['big', 'trancheA', 'trancheB', 'midSize', 'voidMid', 'voidBig'], 100_000],
  ['all_buyer_sales', ALL, undefined],
]) {
  test(`item 8 and 9, ${mode ?? 'legal_threshold (default)'}: the buyer stays exactly on the sales the rule keeps; the rest lose it and their receipts say "Kunde (anonymisiert)"`, () => {
    const t = shop({ mode, bookLimit });
    try {
      const before = Object.fromEntries(ALL.map((k) => [k, saleOf(t.db, t.ids[k])]));
      const receiptsBefore = Object.fromEntries(ALL.map((k) => [k, receiptsOf(t.db, t.ids[k])]));
      assert.match(receiptsBefore.small[0].text, new RegExp(`Käuferin: ${BUYER}`), 'control: the receipt names the buyer');
      assert.equal(receiptsBefore.small.length, 2, 'control: the receipt and its reprint');
      const entries = t.count('journal_entry');
      const erased = erase(t);
      assert.equal(t.count('journal_entry'), entries, 'the erasure books nothing');
      for (const k of ALL) {
        const after = saleOf(t.db, t.ids[k]);
        assert.equal(after.cash_kept_minor, before[k].cash_kept_minor, `${k}: the money is untouched`);
        assert.equal(after.total_minor, before[k].total_minor);
        assert.equal(after.receipt_label, before[k].receipt_label);
        const receipts = receiptsOf(t.db, t.ids[k]);
        if (kept.includes(k)) {
          assert.deepEqual(after, before[k], `${k} keeps its buyer under ${mode}`);
          assert.deepEqual(receipts, receiptsBefore[k], `${k}: its receipts are unchanged`);
        } else {
          assert.equal(after.buyer_name, null, `${k} loses the buyer name`);
          assert.equal(after.buyer_address, null);
          const g = after.gwg_json === null ? null : JSON.parse(after.gwg_json);
          assert.ok(g === null || (Object.keys(g).length === 1 && typeof g.dealRef === 'string'), `${k}: only the deal reference stays: ${after.gwg_json}`);
          if (g !== null) assert.ok(!/Zwyssig/.test(g.dealRef), `${k}: a deal reference naming the person goes: ${g.dealRef}`);
          assert.equal(receipts.length, receiptsBefore[k].length);
          receipts.forEach((r, i) => {
            assert.doesNotMatch(r.text, /Zwyssig|Erfunden/, `${k}: the ${r.kind} receipt keeps the buyer`);
            assert.match(r.text, /Kunde \(anonymisiert\)/, `${k}: the ${r.kind} receipt says the buyer was erased`);
            // Everything else of the receipt is the frozen text, line for line.
            const strip = (s) => s.split('\n').filter((l) => !/Käuferin|Zwyssig|Erfunden|Kunde \(anonymisiert\)/.test(l));
            assert.deepEqual(strip(r.text), strip(receiptsBefore[k][i].text), `${k}: amounts, VAT and the number stay`);
          });
        }
      }
      const retained = erased.retained.find((r) => r.table === 'pos_sale');
      assert.equal(retained.rows, kept.length, 'the report counts the sales that keep a buyer');
      assert.equal(erased.retentionErased.posSaleBuyers, ALL.length - kept.length);
      // The address a receipt was e-mailed to goes on every sale (it is an address, not a booked figure).
      assert.deepEqual(t.db.prepare('SELECT DISTINCT recipient FROM pos_receipt_email').all().map((r) => r.recipient), ['[anonymisiert]']);
      // Every guard is back: nothing of a sale, a receipt or the mail log can be changed afterwards.
      assert.throws(() => t.db.prepare('UPDATE pos_sale SET total_minor = 1 WHERE id = ?').run(t.ids.big), /append-only/);
      assert.throws(() => t.db.prepare("UPDATE pos_receipt SET text = 'x'").run(), /append-only/);
      assert.throws(() => t.db.prepare("UPDATE pos_receipt_email SET recipient = 'x'").run(), /append-only/);
      // The verbs read the erased sales: the day's receipts and a new reprint carry no buyer.
      const reprint = must(t.c('pos_receipt_reprint', { saleId: t.ids.small, idempotencyKey: 'reprint-after' }), 'reprint after');
      if (!kept.includes('small')) assert.doesNotMatch(reprint.receipt.text, /Zwyssig/);
      // A replay answers the first erasure and changes nothing.
      const again = must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase' }), 'replay');
      assert.deepEqual(again.retentionErased, erased.retentionErased);
    } finally {
      t.deps.store.close();
    }
  });
}

test('item 8: a precious-metals dealer keeps the buyer above CHF 15\'000 (GwG Art. 8a Abs. 2bis)', () => {
  const t = shop({ dealerKind: 'precious_metals' });
  try {
    erase(t);
    assert.equal(saleOf(t.db, t.ids.big).buyer_name, BUYER, 'CHF 35\'000 of precious metals is above CHF 15\'000');
    assert.equal(saleOf(t.db, t.ids.trancheA).buyer_name, BUYER, 'two tranches of CHF 9\'000 and 7\'500 pass it together');
    assert.equal(saleOf(t.db, t.ids.midSize).buyer_name, null, 'CHF 5\'000 is not');
  } finally {
    t.deps.store.close();
  }
});

test('item 8: under configured_limit a sale at or below the book\'s own limit loses its buyer', () => {
  const t = shop({ mode: 'configured_limit', bookLimit: 5_000_000 });
  try {
    erase(t);
    assert.equal(saleOf(t.db, t.ids.midSize).buyer_name, null, 'CHF 5\'000 is not above a CHF 50\'000 limit');
    assert.equal(saleOf(t.db, t.ids.trancheA).buyer_name, BUYER, 'the deal is above it');
  } finally {
    t.deps.store.close();
  }
});

test('item 10: the IBAN history keeps an IBAN only behind a generated payment file; every other IBAN goes', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  const ws = t.workspaceId;
  try {
    const v = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'vendor', idempotencyKey: 'v' }), 'contact').contact.id;
    db.pragma('foreign_keys = OFF');
    insertRow(db, 'creditor_bank_profile', { id: 'cbp-1', workspace_id: ws, contact_id: v, iban: PAID_IBAN, is_qr_iban: 0, updated_by: 'studio', updated_at: AT, pending_iban: OLD_IBAN, pending_by: 'studio', pending_at: AT });
    // The supplier first had OLD_IBAN (on a batch discarded before its file), then PAID_IBAN, which a generated
    // pain.001 batch paid; a later proposal back to OLD_IBAN waits.
    insertRow(db, 'creditor_bank_profile_change', { id: 'cbc-1', workspace_id: ws, contact_id: v, old_iban: null, new_iban: OLD_IBAN, outcome: 'created', source: 'person', actor: 'studio', at: AT });
    insertRow(db, 'creditor_bank_profile_change', { id: 'cbc-2', workspace_id: ws, contact_id: v, old_iban: OLD_IBAN, new_iban: PAID_IBAN, outcome: 'applied', source: 'person', actor: 'studio', at: AT });
    insertRow(db, 'creditor_bank_profile_change', { id: 'cbc-3', workspace_id: ws, contact_id: v, old_iban: PAID_IBAN, new_iban: OLD_IBAN, outcome: 'proposed', source: 'agent', actor: 'agent', at: AT });
    insertRow(db, 'payment_batch', { id: 'pb-1', workspace_id: ws, bank_account_id: 'ba-1', execution_date: '2026-09-02', status: 'generated', generated_at: AT, idempotency_key: 'pb-1', created_at: AT, created_by: 'studio' });
    insertRow(db, 'payment_batch_item', { id: 'pbi-1', batch_id: 'pb-1', workspace_id: ws, vendor_bill_id: 'vb-1', vendor_id: v, amount_minor: 10000, currency: 'CHF', creditor_iban: 'CH93 0076 2011 6238 5295 7', creditor_name: BUYER, created_at: AT });
    insertRow(db, 'payment_batch', { id: 'pb-2', workspace_id: ws, bank_account_id: 'ba-1', execution_date: '2026-08-02', status: 'discarded', generated_at: null, idempotency_key: 'pb-2', created_at: AT, created_by: 'studio' });
    insertRow(db, 'payment_batch_item', { id: 'pbi-2', batch_id: 'pb-2', workspace_id: ws, vendor_bill_id: 'vb-2', vendor_id: v, amount_minor: 10000, currency: 'CHF', creditor_iban: OLD_IBAN, creditor_name: BUYER, created_at: AT });
    // Another workspace's history names the same contact id (a forged cross-tenant reference): it must stay.
    const other = must(getAction('create_workspace').run({ ...t.deps, actor: 'studio' }, { name: 'Andere GmbH', idempotencyKey: 'ws-other' }), 'ws').workspaceId;
    insertRow(db, 'creditor_bank_profile_change', { id: 'cbc-x', workspace_id: other, contact_id: v, old_iban: null, new_iban: OLD_IBAN, outcome: 'created', source: 'person', actor: 'studio', at: AT });
    db.pragma('foreign_keys = ON');
    const erased = erase({ ...t, buyer: v });
    const rows = db.prepare('SELECT id, old_iban, new_iban, outcome, actor, at FROM creditor_bank_profile_change WHERE workspace_id = ? ORDER BY id').all(ws).map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { id: 'cbc-1', old_iban: null, new_iban: null, outcome: 'created', actor: 'studio', at: AT },
      { id: 'cbc-2', old_iban: null, new_iban: PAID_IBAN, outcome: 'applied', actor: 'studio', at: AT },
      { id: 'cbc-3', old_iban: PAID_IBAN, new_iban: null, outcome: 'proposed', actor: 'agent', at: AT },
    ], 'the never-paid IBAN is erased, the paid one stays with who and when');
    const retained = erased.retained.find((r) => r.table === 'creditor_bank_profile_change');
    assert.equal(retained.rows, 2);
    assert.match(retained.reason, /payment_instruction/);
    assert.equal(erased.retentionErased.ibanHistoryRows, 3);
    assert.equal(db.prepare("SELECT creditor_iban AS i FROM payment_batch_item WHERE id = 'pbi-2'").get().i, '', 'the discarded draft lost its IBAN');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM creditor_bank_profile WHERE workspace_id = ?').get(ws).n, 0, 'the profile and its pending IBAN went');
    const own = JSON.stringify(db.prepare('SELECT * FROM creditor_bank_profile_change WHERE workspace_id = ?').all(ws));
    assert.ok(!own.includes(OLD_IBAN), 'the never-paid IBAN survives in the history');
    assert.equal(db.prepare("SELECT new_iban AS v FROM creditor_bank_profile_change WHERE id = 'cbc-x'").get().v, OLD_IBAN, '§H-TENANT');
    assert.throws(() => db.prepare("UPDATE creditor_bank_profile_change SET actor = 'x' WHERE id = 'cbc-2'").run(), /creditor_bank_profile_change_immutable/, 'the guard is back');
  } finally {
    t.deps.store.close();
  }
});

test('§H-TENANT: the erasure touches only its own workspace\'s sales and receipts', () => {
  const t = shop();
  try {
    const other = must(getAction('create_workspace').run({ ...t.deps, actor: 'studio' }, { name: 'Andere GmbH', idempotencyKey: 'ws-other' }), 'ws').workspaceId;
    t.db.pragma('foreign_keys = OFF');
    insertRow(t.db, 'pos_sale', { id: 'sale-x', workspace_id: other, register_id: 'reg-1', kind: 'sale', training: 0, receipt_no: 1, receipt_label: '0001', date: '2026-09-01', price_mode: 'gross', contact_id: t.buyer, buyer_name: BUYER, buyer_address: ADDRESS, total_minor: 100, created_at: AT, created_by: 'studio' });
    insertRow(t.db, 'pos_receipt', { id: 'rcpt-x', workspace_id: other, kind: 'sale', sale_id: 'sale-x', text: `Käuferin: ${BUYER}`, created_at: AT, created_by: 'studio' });
    t.db.pragma('foreign_keys = ON');
    erase(t);
    assert.equal(saleOf(t.db, 'sale-x').buyer_name, BUYER);
    assert.equal(t.db.prepare("SELECT text FROM pos_receipt WHERE id = 'rcpt-x'").get().text, `Käuferin: ${BUYER}`);
  } finally {
    t.deps.store.close();
  }
});

// --- Code critic r1 (non-author, 01.12.2026) -------------------------------------------------------------------

test('critic r1 #2 and #6: a buyer typed at the till (not the contact\'s name, a two-line address) survives nowhere: not in the stored results, not in the trace, and the receipt shows one anonymised line', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
    const typedName = 'Quirin Fantasiename';
    const typedAddress = 'Erfundenweg 9\n9999 Nirgendwo';
    const sale = must(t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: typedName, buyerAddress: typedAddress, idempotencyKey: 'typed' }), 'sale');
    assert.match(sale.receipt.text, /Käuferin: Quirin Fantasiename\nErfundenweg 9\n9999 Nirgendwo/, 'control: the receipt prints the typed buyer');
    // The agent's call log as MCP writes it, with the same arguments.
    db.pragma('foreign_keys = OFF');
    insertRow(db, 'agent_call', { id: 'agent_call_1', workspace_id: t.workspaceId, turn_id: 'agent_turn_1', seq: 1, verb: 'pos_sale_post', kind: 'write', args_json: JSON.stringify({ contactId: buyer, buyerName: typedName, buyerAddress: typedAddress }), ok: 1, at: AT });
    db.pragma('foreign_keys = ON');
    const hit = () =>
      [
        ...db.prepare('SELECT result_json AS v FROM idempotency WHERE workspace_id = ?').all(t.workspaceId),
        ...db.prepare('SELECT args_json AS v FROM agent_call WHERE workspace_id = ?').all(t.workspaceId),
        ...db.prepare('SELECT text AS v FROM pos_receipt WHERE workspace_id = ?').all(t.workspaceId),
      ].filter((r) => /Fantasiename|Erfundenweg|Nirgendwo/.test(r.v ?? '')).length;
    assert.ok(hit() >= 3, 'control: the stored result, the trace and the receipt hold the typed buyer');
    erase({ ...t, buyer });
    assert.equal(hit(), 0, 'the typed buyer survives in a stored result, the trace or a receipt');
    const text = db.prepare('SELECT text FROM pos_receipt WHERE sale_id = ?').get(sale.sale.saleId).text;
    assert.match(text, /Total CHF 400\.00\nMWST[^\n]*\nBar {2}400\.00\nKunde \(anonymisiert\)$/, `one anonymised line, nothing stray: ${text}`);
    // A replay of the sale answers the redacted record, never the buyer.
    const replay = t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: typedName, buyerAddress: typedAddress, idempotencyKey: 'typed' });
    assert.doesNotMatch(JSON.stringify(replay), /Fantasiename|Erfundenweg|Nirgendwo/);
  } finally {
    t.deps.store.close();
  }
});

test('critic r1 #3: a real-estate dealer keeps the buyer of any cash sale (GwG Art. 8a Abs. 4), under both thresholds', () => {
  for (const mode of [undefined, 'configured_limit']) {
    const t = posWorld();
    try {
      t.set('cash.gwg_warning', 'on');
      t.set('cash.gwg_dealer_kind', 'real_estate');
      const buyer = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
      const up = (name) => must(t.c('files_upload', { title: name, filename: `${name}.pdf`, mime: 'application/pdf', contentBase64: Buffer.from(`%PDF-1.4 ${name}`).toString('base64'), idempotencyKey: `f-${name}` }), name);
      const fid = (r) => r.file?.id ?? r.fileId ?? r.id;
      const id = must(t.c('pos_sale_post', {
        lines: [{ description: 'Anzahlung Parzelle', unitPriceMinor: 5_000_000 }], tenders: [{ tender: 'cash', amountMinor: 5_000_000 }],
        contactId: buyer, buyerName: BUYER, buyerAddress: ADDRESS, gwg: { dealRef: 'Parzelle 12', idCopyFileId: fid(up('ausweis')), beneficialOwnerFileId: fid(up('formular')) }, idempotencyKey: 'land',
      }), 'sale').sale.saleId;
      if (mode !== undefined) t.set('contacts.erasure_pos_buyer_retention', mode);
      const erased = must(t.c('contacts_anonymise', { contactId: buyer, idempotencyKey: 'erase' }), 'erase');
      assert.equal(t.deps.store.db.prepare('SELECT buyer_name FROM pos_sale WHERE id = ?').get(id).buyer_name, BUYER, `${mode ?? 'legal_threshold'}: the identified buyer stays`);
      assert.deepEqual(erased.gwgFilesLeft, []);
    } finally {
      t.deps.store.close();
    }
  }
});

test('critic r1 #5: a second erasure finds the sales erased and reports no new work', () => {
  const t = shop();
  try {
    const first = erase(t);
    assert.ok(first.retentionErased.posSaleBuyers > 0, 'control');
    const second = must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase-2' }), 'second erasure');
    assert.deepEqual(second.retentionErased, { ibanHistoryRows: 0, posSaleBuyers: 0, posReceipts: 0, posReceiptEmails: 0 });
  } finally {
    t.deps.store.close();
  }
});

test('critic r2: a typed buyer address leaves only the records linked to the person; the same words in unrelated trace rows stay', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
    const typedAddress = 'Erfundenweg 9\n9998 Müsterwil\nSchweiz';
    must(t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: 'Quirin Fantasiename', buyerAddress: typedAddress, idempotencyKey: 'typed' }), 'sale');
    db.pragma('foreign_keys = OFF');
    // Linked: the call that posted the sale names the contact and the buyer.
    insertRow(db, 'agent_call', { id: 'agent_call_1', workspace_id: t.workspaceId, turn_id: 'agent_turn_1', seq: 1, verb: 'pos_sale_post', kind: 'write', args_json: JSON.stringify({ contactId: buyer, buyerName: 'Quirin Fantasiename', buyerAddress: typedAddress }), ok: 1, at: AT });
    // Unrelated: another person's address and a prose turn with the same town and country.
    const unrelatedArgs = JSON.stringify({ name: 'Muster GmbH', address: 'Bahnhofstrasse 1\n9998 Müsterwil\nSchweiz' });
    insertRow(db, 'agent_call', { id: 'agent_call_2', workspace_id: t.workspaceId, turn_id: 'agent_turn_2', seq: 1, verb: 'create_contact', kind: 'write', args_json: unrelatedArgs, ok: 1, at: AT });
    const unrelatedTurn = 'Lege den Lieferanten Muster GmbH in 9998 Müsterwil, Schweiz an.';
    insertRow(db, 'agent_turn', { id: 'agent_turn_2', workspace_id: t.workspaceId, text: unrelatedTurn, at: AT });
    db.pragma('foreign_keys = ON');
    erase({ ...t, buyer });
    const linked = db.prepare("SELECT args_json AS v FROM agent_call WHERE id = 'agent_call_1'").get().v;
    assert.doesNotMatch(linked, /Fantasiename|Erfundenweg|9998 Müsterwil|Schweiz/, `the linked call keeps the buyer: ${linked}`);
    assert.equal(db.prepare("SELECT args_json AS v FROM agent_call WHERE id = 'agent_call_2'").get().v, unrelatedArgs, 'an unrelated call is untouched');
    assert.equal(db.prepare("SELECT text AS v FROM agent_turn WHERE id = 'agent_turn_2'").get().v, unrelatedTurn, 'an unrelated turn is untouched');
  } finally {
    t.deps.store.close();
  }
});

test('security review: the send log of the person loses the typed buyer address too (the log rows are the identity\'s own)', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
    must(t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: 'Quirin Fantasiename', buyerAddress: 'Erfundenweg 9\n9998 Müsterwil', idempotencyKey: 'typed' }), 'sale');
    db.pragma('foreign_keys = OFF');
    insertRow(db, 'dispatches', { id: 'dsp-1', workspace_id: t.workspaceId, contact_id: buyer, document_kind: 'receipt', channel: 'email', locale: 'de-CH', subject_resolved: 'Ihre Quittung', body_resolved: 'Geliefert an Erfundenweg 9, 9998 Müsterwil.', outcome: 'sent', actor: 'studio', sent_at: AT });
    insertRow(db, 'dispatches', { id: 'dsp-2', workspace_id: t.workspaceId, contact_id: null, document_kind: 'receipt', channel: 'email', locale: 'de-CH', subject_resolved: 'Quittung', body_resolved: 'Geliefert an Bahnhofstrasse 1, 9998 Müsterwil.', outcome: 'sent', actor: 'studio', sent_at: AT });
    db.pragma('foreign_keys = ON');
    erase({ ...t, buyer });
    assert.doesNotMatch(db.prepare("SELECT body_resolved AS v FROM dispatches WHERE id = 'dsp-1'").get().v, /Erfundenweg|9998 Müsterwil/);
    assert.equal(db.prepare("SELECT body_resolved AS v FROM dispatches WHERE id = 'dsp-2'").get().v, 'Geliefert an Bahnhofstrasse 1, 9998 Müsterwil.', 'another person\'s send log is untouched');
  } finally {
    t.deps.store.close();
  }
});

// --- The copy-sweep re-cut (three critic FAILs on finding copies; one link set, one needle split) ----------------

test('re-cut: every stored copy keyed by the sale or its receipt loses the buyer: a reprint, a receipt e-mailed to a typed address, a void, a dropped deal reference; an unrelated copy with the same words stays', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    t.set('pos.receipt_email', 'on');
    const buyer = must(t.c('create_contact', { name: 'Ida Qwy', kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
    const sale = must(t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: 'Quirin Fantasiename', buyerAddress: 'Erfundenweg 9\n9999 Nirgendwo', gwg: { dealRef: 'Fantasiename Küche' }, idempotencyKey: 'typed' }), 'sale').sale.saleId;
    const reprint = () => t.c('pos_receipt_reprint', { saleId: sale, idempotencyKey: 'reprint' });
    must(reprint(), 'reprint');
    // The receipt e-mail: with no relay the verb refuses, so its stored result is written as the engine would.
    db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, 'mail-1', 'pos_receipt_email', ?, ?)").run(
      t.workspaceId, JSON.stringify({ ok: true, saleId: sale, email: 'quirin.typed@example.ch', transmitted: true }), AT,
    );
    db.pragma('foreign_keys = OFF');
    // ... and the log row the verb writes beside it.
    insertRow(db, 'pos_receipt_email', { id: 'mail-row-1', workspace_id: t.workspaceId, sale_id: sale, recipient: 'quirin.typed@example.ch', outcome: 'sent', created_at: AT, created_by: 'studio' });
    insertRow(db, 'agent_call', { id: 'agent_call_9', workspace_id: t.workspaceId, turn_id: 'agent_turn_9', seq: 1, verb: 'pos_receipt_email', kind: 'write', args_json: JSON.stringify({ saleId: sale, email: 'quirin.typed@example.ch' }), ok: 1, at: AT });
    // An unrelated copy: another sale's stored result with the same street words and a contact whose short name is a substring.
    db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, 'other-1', 'pos_sale_post', ?, ?)").run(
      t.workspaceId, JSON.stringify({ ok: true, sale: { saleId: 'possale_other', buyerName: 'Ida Qwyss Andere', buyerAddress: 'Erfundenweg 9\n9999 Nirgendwo' } }), AT,
    );
    db.pragma('foreign_keys = ON');
    must(t.c('pos_sale_void', { saleId: sale, reason: 'Fehlbuchung', idempotencyKey: 'void' }), 'void');
    erase({ ...t, buyer });
    const leaks = db
      .prepare("SELECT verb, key, result_json AS v FROM idempotency WHERE workspace_id = ? AND key != 'other-1'")
      .all(t.workspaceId)
      .filter((r) => /Fantasiename|Erfundenweg|Nirgendwo|quirin\.typed/.test(r.v));
    assert.deepEqual(leaks.map((r) => `${r.verb}/${r.key}`), [], 'a stored copy keeps the buyer');
    assert.doesNotMatch(db.prepare("SELECT args_json AS v FROM agent_call WHERE id = 'agent_call_9'").get().v, /quirin\.typed/);
    assert.doesNotMatch(JSON.stringify(reprint()), /Fantasiename|Erfundenweg|Nirgendwo/, 'a replay of the reprint');
    const other = JSON.parse(db.prepare("SELECT result_json AS v FROM idempotency WHERE key = 'other-1'").get().v);
    assert.equal(other.sale.buyerAddress, 'Erfundenweg 9\n9999 Nirgendwo', 'an unrelated copy keeps its address (it is not linked)');
  } finally {
    t.deps.store.close();
  }
});

test('re-cut A1 and A2: prose naming the buyer without any id loses the address; a short name links nothing; a void reason loses the buyer', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: 'Ida', kind: 'person', partyRole: 'customer', idempotencyKey: 'buyer' }), 'contact').contact.id;
    const sale = must(t.c('pos_sale_post', { lines: [{ description: 'Holzlöffel', unitPriceMinor: 40_000 }], tenders: [{ tender: 'cash', amountMinor: 40_000 }], contactId: buyer, buyerName: 'Quirin Fantasiename', buyerAddress: 'Erfundenweg 9, 9999 Nirgendwo', idempotencyKey: 'typed' }), 'sale').sale.saleId;
    must(t.c('pos_sale_void', { saleId: sale, reason: 'Quirin Fantasiename hat storniert', idempotencyKey: 'void' }), 'void');
    db.pragma('foreign_keys = OFF');
    const prose = 'Barverkauf an Quirin Fantasiename, Erfundenweg 9, 9999 Nirgendwo';
    insertRow(db, 'agent_turn', { id: 'agent_turn_p', workspace_id: t.workspaceId, text: prose, at: AT });
    // The contact's own name is a short single word: it links nothing (an unrelated turn with "Ida" and the address stays).
    const unrelated = 'Ida aus dem Lager wohnt am Erfundenweg 9, 9999 Nirgendwo';
    insertRow(db, 'agent_turn', { id: 'agent_turn_u', workspace_id: t.workspaceId, text: unrelated, at: AT });
    db.pragma('foreign_keys = ON');
    erase({ ...t, buyer });
    const p = db.prepare("SELECT text FROM agent_turn WHERE id = 'agent_turn_p'").get().text;
    assert.doesNotMatch(p, /Fantasiename|Erfundenweg|Nirgendwo/, `the prose turn keeps the buyer: ${p}`);
    assert.equal(db.prepare("SELECT text FROM agent_turn WHERE id = 'agent_turn_u'").get().text.includes('Erfundenweg 9, 9999 Nirgendwo'), true, 'a short single-word name links no row');
    const reasons = db.prepare('SELECT reason FROM pos_sale WHERE workspace_id = ? AND reason IS NOT NULL').all(t.workspaceId).map((r) => r.reason);
    assert.ok(reasons.length > 0, 'control: the void carries a reason');
    for (const r of reasons) assert.doesNotMatch(r, /Fantasiename/, `the void reason keeps the buyer: ${r}`);
    for (const r of db.prepare('SELECT text FROM pos_receipt WHERE workspace_id = ?').all(t.workspaceId)) assert.doesNotMatch(r.text, /Fantasiename/);
    assert.throws(() => db.prepare("UPDATE pos_sale SET reason = 'x'").run(), /append-only/, 'the guard is back');
  } finally {
    t.deps.store.close();
  }
});

test('critic r4 B1: the contact\'s house number equal to an amount and its postal code equal to the receipt number leave the frozen receipt untouched outside the buyer block', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: 'Ottilie Zwyssig', kind: 'person', partyRole: 'customer', address: { street: 'Zwyssigweg', houseNo: '125', zip: '0001', city: 'Bern', country: 'CH' }, idempotencyKey: 'buyer' }), 'contact').contact.id;
    const sale = must(t.c('pos_sale_post', { lines: [{ description: 'Stuhl Bern', unitPriceMinor: 12_500 }], tenders: [{ tender: 'cash', amountMinor: 12_500 }], contactId: buyer, buyerName: 'Ottilie Zwyssig', buyerAddress: 'Zwyssigweg 125, 0001 Bern', idempotencyKey: 's' }), 'sale');
    assert.equal(sale.sale.receiptLabel, '0001', 'control: the receipt number equals the postal code');
    const before = db.prepare('SELECT text FROM pos_receipt WHERE sale_id = ?').get(sale.sale.saleId).text;
    assert.match(before, /125\.00/, 'control: the amount equals the house number');
    must(t.c('pos_sale_void', { saleId: sale.sale.saleId, reason: 'Falscher Stuhl, 125.00 zurück', idempotencyKey: 'void' }), 'void');
    erase({ ...t, buyer });
    const after = db.prepare('SELECT text FROM pos_receipt WHERE sale_id = ?').get(sale.sale.saleId).text;
    const strip = (s) => s.split('\n').filter((l) => !/Käuferin|Zwyssig|Kunde \(anonymisiert\)/.test(l));
    assert.deepEqual(strip(after), strip(before), `every line outside the buyer block is unchanged:\n${after}`);
    assert.match(after, /Kunde \(anonymisiert\)/);
    assert.doesNotMatch(after, /Zwyssig/);
    const reason = db.prepare("SELECT reason FROM pos_sale WHERE workspace_id = ? AND kind = 'void'").get(t.workspaceId).reason;
    assert.equal(reason, 'Falscher Stuhl, 125.00 zurück', 'the void reason keeps its amount');
  } finally {
    t.deps.store.close();
  }
});

test('security review r5: the person\'s send log loses the VAT number and a one-word deal reference naming the person; its amounts stay', () => {
  const t = posWorld();
  const db = t.deps.store.db;
  try {
    const buyer = must(t.c('create_contact', { name: 'Ottilie Zwyssig', kind: 'company', partyRole: 'customer', vatNumber: 'CHE-116.281.277 MWST', address: { street: 'Zwyssigweg', houseNo: '125', zip: '9999', city: 'Bern', country: 'CH' }, idempotencyKey: 'buyer' }), 'contact').contact.id;
    must(t.c('pos_sale_post', { lines: [{ description: 'Stuhl', unitPriceMinor: 12_500 }], tenders: [{ tender: 'cash', amountMinor: 12_500 }], contactId: buyer, buyerName: 'Ottilie Zwyssig', gwg: { dealRef: 'Zwyssig' }, idempotencyKey: 's' }), 'sale');
    db.pragma('foreign_keys = OFF');
    insertRow(db, 'dispatches', { id: 'dsp-v', workspace_id: t.workspaceId, contact_id: buyer, document_kind: 'receipt', channel: 'email', locale: 'de-CH', subject_resolved: 'Quittung Zwyssig', body_resolved: 'MWST-Nr. CHE-116.281.277, Betrag CHF 125.00, Bern', outcome: 'sent', actor: 'studio', sent_at: AT });
    db.pragma('foreign_keys = ON');
    erase({ ...t, buyer });
    const row = db.prepare("SELECT subject_resolved AS s, body_resolved AS b FROM dispatches WHERE id = 'dsp-v'").get();
    assert.doesNotMatch(`${row.s} ${row.b}`, /CHE-116|Zwyssig/, JSON.stringify(row));
    assert.match(row.b, /CHF 125\.00, Bern/, 'the amount and a single-token town stay');
  } finally {
    t.deps.store.close();
  }
});
