// A13 and A11 US-A11.7: the figures on paper are the figures booked. Random invoices over several rates, codes and tax eras,
// credited in random parts until nothing is left: for every issue the draft before it, the paper, the document, the posted
// entry and the VAT return say the same base and tax, per rate and per code, and all Gutschriften together are the invoice.
// MWSTG Art. 26 Abs. 2 lit. f: https://www.fedlex.admin.ch/eli/cc/2009/615/de#art_26. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { upsertTaxCode } from '../../dist/core/vat/taxCodes.js';
import { computeLineTax } from '../../dist/core/vat/applyVat.js';
import { createCreditNote, createDocument, issueCreditNote, issueInvoice } from '../../dist/core/sales/index.js';
import { documentSheet } from '../../dist/core/sales/issuedArtifacts.js';
import { recordExchangeRate } from '../../dist/core/fx/rates.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-22T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '8400', town: 'Winterthur', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, default_currency, lang, created_at)
       VALUES ('ct_1', ?, 'customer', 'Müller & Söhne AG', 'Musterstrasse', '5', '8000', 'Zürich', 'CH', 'CHF', 'de-CH', ?)`,
    )
    .run(workspaceId, AT);
  // A second code at the normal rate, and one without tax that is none of the seeded ones.
  ok(upsertTaxCode(ctx, { code: 'UST81B', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatz Filiale' }));
  ok(upsertTaxCode(ctx, { code: 'MELD', kind: 'zero', rateBp: 0, formLine: '225', label: 'Meldeverfahren (Art. 38)' }));
  return { ctx, store, deps, workspaceId, db: store.db };
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const minor = (t) => Math.round(Number(t.replace(/'/g, '')) * 100);
const add = (m, k, base, tax) => {
  const v = m.get(k) ?? { base: 0, tax: 0 };
  m.set(k, { base: v.base + base, tax: v.tax + tax });
};
/** Rows without a base and without a tax say nothing, on paper and here. */
const plain = (m) => Object.fromEntries([...m].filter(([, v]) => v.base !== 0 || v.tax !== 0).sort(([a], [b]) => (a < b ? -1 : 1)));

/** What the paper prints, read off the drawn texts alone: per rate or reason its base and its tax, the net and the total. */
function paper(b, documentId) {
  const s = ok(documentSheet(b.ctx, { documentId }));
  const out = new Map();
  const totals = s.pages.flatMap((p) => p.ops).filter((o) => o.op === 'text' && o.ref?.kind === 'totals');
  const rows = [];
  for (const t of totals) {
    const row = rows.at(-1);
    // The label first (it may run over two lines), its figure at the right edge beside the first line of it.
    if (/^-?[\d']+\.\d\d$/.test(t.text) && t.x + t.width > 540) row.value = minor(t.text);
    else if (row === undefined || row.field !== t.ref.field || row.y >= t.y || row.done) rows.push({ field: t.ref.field, y: t.y, label: t.text });
    else row.label += ` ${t.text}`;
  }
  const value = (f) => rows.find((r) => r.field === f)?.value;
  const vat = rows.filter((r) => r.field.startsWith('vat:'));
  for (const r of vat) {
    const [label, base] = r.label.split(' auf ');
    add(out, label, base === undefined ? value('net') : minor(base), r.value);
  }
  return { vat: plain(out), net: value('net'), total: value('total'), draft: s.draft };
}

const WORD = { EXPORT0: 'Steuerbefreit (Art. 23 MWSTG)', AUSLAND0: 'Leistung im Ausland (Art. 7 und 8 MWSTG)', AUSGENOMMEN: 'Von der Steuer ausgenommen (Art. 21 MWSTG)', MELD: 'Meldeverfahren (Art. 38)' };
/** What the entry of a document stamped, per rate as the paper names it and per Ziffer and rate as the return reads it. */
function booked(b, documentId, sign) {
  const { posted_entry_id: entry } = b.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').get(documentId);
  const byRate = new Map();
  const byLine = new Map();
  for (const l of b.db.prepare('SELECT tax_code, supply_date, tax_base_minor AS base, tax_amount_minor AS tax FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').all(entry)) {
    const r = computeLineTax(b.ctx, { amountMinor: 0, amountIsGross: false, taxCode: l.tax_code, supplyDate: l.supply_date ?? '2026-12-22' });
    add(byRate, WORD[l.tax_code] ?? `MWST ${r.rateBp / 100} %`, sign * l.base || 0, sign * l.tax || 0);
    add(byLine, `${r.formLine}:${r.rateBp}`, sign * l.base || 0, sign * l.tax || 0);
  }
  const liability = b.db.prepare("SELECT SUM(credit_minor - debit_minor) AS v FROM journal_line j JOIN account a ON a.id = j.account_id WHERE j.entry_id = ? AND a.number = '2200'").get(entry).v ?? 0;
  return { byRate: plain(byRate), byLine, liability: sign * liability || 0 };
}
const document = (b, id) => b.db.prepare('SELECT subtotal_minor, tax_minor, total_minor FROM document WHERE id = ?').get(id);
const figures = (p) => ({ vat: p.vat, net: p.net, total: p.total });

test('60 random invoices credited in random parts: draft = paper = ledger, per rate, and the parts are the invoice', () => {
  const b = book();
  const codes = ['UST81', 'UST81B', 'UST26', 'UST38', 'EXPORT0', 'AUSLAND0', 'AUSGENOMMEN', 'MELD'];
  const filed = new Map();
  const file = (p, sign) => Object.entries(p.vat).forEach(([label, v]) => add(filed, label, sign * v.base, sign * v.tax));
  let credits = 0;
  let closing = 0;
  for (let seed = 1; seed <= 60; seed += 1) {
    const r = rng(seed);
    const n = 1 + Math.floor(r() * 5);
    const lines = Array.from({ length: n }, (_, i) => ({
      description: `Position ${i + 1}`,
      quantityMilli: 1000 * (1 + Math.floor(r() * 6)),
      unitPriceMinor: 1 + Math.floor(r() * (r() < 0.5 ? 200 : 30000)),
      taxCode: codes[Math.floor(r() * (r() < 0.6 ? 4 : codes.length))],
      ...(r() < 0.3 ? { supplyDate: '2023-11-05' } : {}),
    }));
    const id = ok(createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency: 'CHF', lines })).document.id;
    const said = figures(paper(b, id));
    ok(issueInvoice(b.ctx, { invoiceId: id }));
    const invoice = { paper: figures(paper(b, id)), ledger: booked(b, id, 1), row: document(b, id) };
    assert.deepEqual(said, invoice.paper, `invoice ${seed}: the draft said it`);
    assert.deepEqual(invoice.paper.vat, invoice.ledger.byRate, `invoice ${seed}: paper and ledger`);
    assert.equal(invoice.ledger.liability, invoice.row.tax_minor);
    file(invoice.paper, 1);
    // Every third invoice stays credited in part, so the return of the quarter is not all nothing.
    const partly = seed % 3 === 0;

    const left = lines.map((l) => l.quantityMilli / 1000);
    const sum = { net: 0, tax: 0, total: 0, byLine: new Map() };
    for (let k = 1; left.some((q) => q > 0); k += 1) {
      const whole = k === 1 && r() < 0.15;
      const take = left.map((q) => (q === 0 ? 0 : k > 12 ? q : Math.floor(r() * (q + 1))));
      if (!whole && take.every((q) => q === 0)) continue;
      const input = whole ? {} : { mode: 'partial', lines: take.flatMap((q, i) => (q === 0 ? [] : [{ position: i + 1, quantityMilli: q * 1000 }])) };
      const c = ok(createCreditNote(b.ctx, { fromInvoiceId: id, ...input, idempotencyKey: `c${seed}-${k}` })).document.id;
      const draft = paper(b, c);
      assert.equal(draft.draft, true);
      ok(issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: `i${seed}-${k}` }));
      const name = `invoice ${seed}, Gutschrift ${k}`;
      const p = figures(paper(b, c));
      const ledger = booked(b, c, -1);
      const row = document(b, c);
      assert.deepEqual(figures(draft), p, `${name}: the draft said it`);
      assert.deepEqual(p.vat, ledger.byRate, `${name}: paper and ledger per rate`);
      assert.equal(p.total, row.total_minor, `${name}: the total`);
      assert.equal(ledger.liability, row.tax_minor, `${name}: account 2200`);
      if (p.net !== undefined) assert.equal(Object.values(p.vat).reduce((s, v) => s + v.tax, 0), row.tax_minor, `${name}: the taxes are the tax`);
      left.forEach((q, i) => (left[i] = whole ? 0 : q - take[i]));
      sum.net += row.subtotal_minor;
      sum.tax += row.tax_minor;
      sum.total += row.total_minor;
      for (const [code, v] of ledger.byLine) add(sum.byLine, code, v.base, v.tax);
      file(p, -1);
      credits += 1;
      if (partly && left.some((q) => q > 0)) break;
      if (left.every((q) => q === 0)) closing += 1;
    }
    if (left.some((q) => q > 0)) continue;
    assert.deepEqual([sum.net, sum.tax, sum.total], [invoice.row.subtotal_minor, invoice.row.tax_minor, invoice.row.total_minor], `invoice ${seed}: the parts are the invoice`);
    assert.deepEqual(plain(sum.byLine), plain(invoice.ledger.byLine), `invoice ${seed}: per Ziffer`);
  }
  // The return of the quarter, per Ziffer, against the sum of the papers alone.
  const lines = ok(getAction('vat_return').run(b.deps, { workspaceId: b.workspaceId, periodStart: '2026-10-01', periodEnd: '2026-12-31' })).lines;
  const LINE = { 'MWST 8.1 %': '303', 'MWST 7.7 %': '302', 'MWST 2.6 %': '313', 'MWST 2.5 %': '312', 'MWST 3.8 %': '343', 'MWST 3.7 %': '342', [WORD.EXPORT0]: '220', [WORD.MELD]: '220', [WORD.AUSLAND0]: '221', [WORD.AUSGENOMMEN]: '230' };
  const perLine = new Map();
  for (const [label, v] of filed) add(perLine, LINE[label], v.base, v.tax);
  const returned = lines.filter((l) => perLine.has(l.code)).map((l) => [l.code, { base: l.baseMinor, tax: l.taxMinor }]);
  assert.deepEqual(plain(new Map(returned)), plain(perLine), 'the VAT return says what the papers say');
  assert.ok(Object.keys(plain(perLine)).length >= 8, 'every rate stands on the return');
  assert.ok(credits > 100 && closing >= 40, `${credits} Gutschriften, ${closing} of them close an invoice`);
});

for (const currency of ['CHF', 'EUR']) {
  test(`a Gutschrift over an amount, and one in a foreign currency: draft = paper = ledger (${currency})`, () => {
    const b = book();
    if (currency === 'EUR') {
      ok(recordExchangeRate(b.ctx, { baseCurrency: 'EUR', rate: '0.9471', asOf: '2026-12-21', source: 'manual', idempotencyKey: 'fx' }));
      // A QR-IBAN carries CHF only, so these go out without a payment part.
      b.db.prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_payment_part', '\"allow\"', ?, 'user_1')").run(b.workspaceId, AT);
    }
    for (let seed = 1; seed <= 12; seed += 1) {
      const r = rng(1000 + seed);
      const lines = ['UST81', 'UST26', 'EXPORT0'].slice(0, 2 + (seed % 2)).map((taxCode) => ({ description: taxCode, quantityMilli: 1000 + Math.floor(r() * 9000), unitPriceMinor: 50 + Math.floor(r() * 9000), taxCode }));
      const id = ok(createDocument(b.ctx, { type: 'invoice', contactId: 'ct_1', currency, lines })).document.id;
      const said = figures(paper(b, id));
      ok(issueInvoice(b.ctx, { invoiceId: id }));
      assert.deepEqual([said, booked(b, id, 1).byRate], [figures(paper(b, id)), said.vat], `invoice ${seed}`);
      let net = document(b, id).subtotal_minor;
      for (let k = 1; net > 0; k += 1) {
        const amountMinor = k === 4 ? net : 1 + Math.floor(r() * net);
        const c = ok(createCreditNote(b.ctx, { fromInvoiceId: id, mode: 'partial', amountMinor, idempotencyKey: `a${seed}-${k}` })).document.id;
        const draft = figures(paper(b, c));
        const issued = issueCreditNote(b.ctx, { creditNoteId: c, idempotencyKey: `b${seed}-${k}` });
        // A share of a line that rounds past what is left of it is refused, and the draft stays a draft.
        if (!issued.ok) {
          assert.equal(issued.error, 'over_credit', JSON.stringify(issued));
          break;
        }
        const p = figures(paper(b, c));
        assert.deepEqual([draft, p.vat, p.total], [p, booked(b, c, -1).byRate, document(b, c).total_minor], `invoice ${seed}, Gutschrift ${k}`);
        net -= amountMinor;
      }
    }
  });
}
