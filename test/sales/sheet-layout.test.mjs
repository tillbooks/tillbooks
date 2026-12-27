// A11 US-A11.7, the sheet: `layoutSheet` over many synthetic documents. Every rule of the contract's section 3 is judged
// on the drawing ops alone, the way a reader of the paper would: nothing outside the page or in the payment part, every
// line and text exactly once and in order, the Übertrag to the Rappen, the totals whole, one payment part at its place.
import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutSheet } from '../../dist/core/sales/sheet/layout.js';
import { PAGE_HEIGHT, PAGE_WIDTH } from '../../dist/core/sales/sheet/model.js';
import { printable, textWidth, wrap } from '../../dist/core/sales/sheet/text.js';
import { money, sheetWords } from '../../dist/core/sales/sheet/words.js';
import { currentVatRates } from '../../dist/core/vat/rateEras.js';

const { normalBp: NORMAL, reducedBp: REDUCED } = currentVatRates();

const MM = 72 / 25.4;
const PART_TOP = PAGE_HEIGHT - 105 * MM;

/** A small generator with a fixed seed: the same documents on every run, named by their seed when one fails. */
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
const WORDS = ['Eiche', 'geölt', 'Montage', 'für', 'Zürich', '«Lausen»', 'à', 'Fr.', '180', 'cm', 'l’étage', 'Oberflächenbehandlung', '€', 'Dvořák', 'und', 'der', 'Donaudampfschifffahrtsgesellschaft'];
function words(r, chars) {
  let s = '';
  while (s.length < chars) s += (s === '' ? '' : r() < 0.06 ? '\n' : ' ') + WORDS[Math.floor(r() * WORDS.length)];
  return s.slice(0, chars).trim() || 'x';
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

function payment(currency) {
  return {
    modules: Array.from({ length: 57 }, (_, i) => (i % 2 ? '01' : '10').repeat(28) + '1'),
    iban: 'CH44 3199 9123 0008 8901 2',
    creditor: { name: 'Atelier Feldmann GmbH', street: 'Wiesenweg 12', place: '8400 Winterthur' },
    debtor: { name: 'Müller & Söhne AG', street: 'Musterstrasse 5', place: '8000 Zürich' },
    reference: '21 00000 00003 13947 14300 09017',
    additional: ['Rechnung R-2026-0001'],
    procedures: [],
    currency,
    amount: '1 243.15',
  };
}

function document(seed) {
  const r = rng(seed);
  const n = r() < 0.15 ? 190 + Math.floor(r() * 180) : 1 + Math.floor(r() * 36);
  const rates = r() < 0.5 ? [NORMAL] : [NORMAL, REDUCED, 0];
  const rows = [];
  let k = 0;
  const part = (kind, extra) => rows.push({ kind, id: `p${++k}`, ...extra });
  if (r() < 0.4) part('group', { label: 'Auftrag A-2026-0014', reference: r() < 0.5 ? 'Ihre Bestellung 4711' : null });
  const long = n > 100 ? 0.02 : 0.25;
  for (let i = 1; i <= n; i += 1) {
    const roll = r();
    const size = r() < long ? 200 + Math.floor(r() * 5800) : 1 + Math.floor(r() * 90);
    const rate = pick(r, rates);
    rows.push({
      kind: 'line', id: `l${i}`, position: i, description: words(r, size), itemNumber: r() < 0.1 ? 'ET-180' : null, quantityMilli: 1 + Math.floor(r() * 90000),
      unit: pick(r, [null, 'Stk', 'Std', 'm²']), unitPriceMinor: Math.floor(r() * 5_000_000), priceOpen: false,
      amountMinor: Math.floor((r() - 0.08) * 90_000_000), rateBp: rate, supply: r() < 0.1 ? '18.12.2026' : null, optional: false,
    });
    if (roll < 0.06) part('page_break', {});
    if (roll > 0.9) part('text', { body: words(r, 1 + Math.floor(r() * (r() < 0.1 ? 9000 : 400))) });
    if (roll > 0.94) part('group', { label: words(r, 30).replace(/\n/g, ' '), reference: null });
    if (roll > 0.96) part('page_break', {}); // directly below a head: the awkward place
    if (roll > 0.98) part('subtotal', { label: null });
  }
  const lines = rows.filter((x) => x.kind === 'line');
  const net = lines.reduce((s, l) => s + l.amountMinor, 0);
  const vat = [...new Set(lines.map((l) => l.rateBp))].map((rateBp) => {
    const base = lines.filter((l) => l.rateBp === rateBp).reduce((s, l) => s + l.amountMinor, 0);
    return { rateBp, kind: rateBp === 0 ? 'export' : 'output', netMinor: base, taxMinor: Math.round((base * rateBp) / 10000) };
  });
  const tax = vat.reduce((s, v) => s + v.taxMinor, 0);
  const currency = r() < 0.2 ? 'EUR' : 'CHF';
  const pays = r() < 0.8;
  const texts = (c) => Array.from({ length: Math.floor(r() * 3) }, () => ({ id: `p${++k}`, body: words(r, 1 + Math.floor(r() * c)) }));
  return {
    kind: 'invoice', locale: pick(r, ['de-CH', 'fr-CH', 'it-CH', 'en']), draft: r() < 0.2, number: 'R-2026-0001', currency, title: r() < 0.2 ? words(r, 60) : null,
    logo: [null, { fileId: 'file_wide', width: 900, height: 40 }, { fileId: 'file_tall', width: 30, height: 500 }][seed % 3],
    sender: { name: 'Atelier Feldmann GmbH', address: ['Wiesenweg 12', '8400 Winterthur'], right: ['CHE-123.456.788 MWST'] },
    recipient: ['Müller & Söhne AG', 'Musterstrasse 5', '8000 Zürich'],
    facts: [{ label: 'Rechnung', value: 'R-2026-0001' }, { label: 'Datum', value: '22.12.2026' }, { label: 'Fällig', value: '21.01.2027' }],
    intro: r() < 0.5 ? words(r, 1 + Math.floor(r() * 600)) : null, headTexts: texts(300), rows, vat, netMinor: net, taxMinor: tax, totalMinor: net + tax,
    footTexts: texts(r() < 0.1 ? 9000 : 500), outro: r() < 0.5 ? words(r, 200) : null,
    footerLines: r() < 0.4 ? ['Vielen Dank', words(r, 180).replace(/\n/g, ' ')] : [], payment: pays ? payment(currency) : null, paymentNote: pays ? null : 'Kein Zahlteil: IBAN fehlt',
  };
}

const squash = (s) => printable(s).replace(/\s+/g, '');
const textsOf = (page) => page.ops.filter((o) => o.op === 'text');
const parse = (s) => Math.round(Number(s.replace(/'/g, '')) * 100);

/** `tall`: a reason in the totals alone fills more than a page, the one case in which they break. */
function check(model, name, tall = false) {
  const pages = layoutSheet(model);
  const say = (why, page) => `${name}, page ${page}: ${why}`;
  const last = pages.length;
  const all = pages.flatMap((p) => textsOf(p).map((t) => ({ ...t, page: p.number })));

  // 1. Nothing outside the printable area, nothing in the payment part, nothing on top of a neighbour.
  for (const p of pages) {
    const slips = p.ops.filter((o) => o.op === 'payment_part');
    assert.equal(slips.length, p.number === last && model.payment !== null ? 1 : 0, say('the payment part stands once, on the last page', p.number));
    const floor = slips.length === 1 ? PART_TOP : PAGE_HEIGHT - 20;
    for (const t of textsOf(p)) {
      assert.ok(t.x >= 47.9 && t.x + t.width <= PAGE_WIDTH - 47.9 && t.y - t.size > 30 && t.y + 0.22 * t.size <= floor, say(`«${t.text}» leaves the page at ${t.x}, ${t.y}`, p.number));
      assert.ok(Math.abs(t.width - textWidth(t.text, t.size, t.bold)) < 1e-6, say('the stated width is the measured one', p.number));
    }
    for (const o of p.ops.filter((x) => x.op === 'rule')) assert.ok(o.x1 >= 47.9 && o.x2 <= PAGE_WIDTH - 47.9 && o.y1 < floor, say('a rule leaves the page', p.number));
    // The logo: once, on the first page, its proportions kept, no word on it.
    const logos = p.ops.filter((o) => o.op === 'image');
    assert.equal(logos.length, p.number === 1 && model.logo !== null ? 1 : 0, say('the logo stands once, on the first page', p.number));
    for (const o of logos) {
      assert.ok(o.x >= 47.9 && o.y > 30 && Math.abs(o.width / o.height - model.logo.width / model.logo.height) < 1e-6, say('the logo keeps its place and proportions', p.number));
      for (const t of textsOf(p)) assert.ok(t.y - t.size >= o.y + o.height || t.x >= o.x + o.width, say(`«${t.text}» stands on the logo`, p.number));
    }
    const rowTexts = textsOf(p).sort((a, b) => a.y - b.y || a.x - b.x);
    rowTexts.forEach((t, i) => {
      for (let j = i + 1; j < rowTexts.length && rowTexts[j].y - t.y < 0.65 * Math.min(rowTexts[j].size, t.size); j += 1) {
        const u = rowTexts[j];
        assert.ok(t.x + t.width <= u.x + 0.01 || u.x + u.width <= t.x + 0.01, say(`«${t.text}» and «${u.text}» overlap`, p.number));
      }
    });
    // 7. Page x of y.
    const numbers = textsOf(p).filter((t) => t.ref?.kind === 'page_number');
    assert.deepEqual(numbers.map((t) => t.text.match(/\d+/g)?.map(Number)), [[p.number, last]], say('page x of y', p.number));
  }

  // 2. The payment part at the foot of the page, 210 x 105 mm.
  if (model.payment !== null) {
    const slip = pages[last - 1].ops.find((o) => o.op === 'payment_part');
    assert.ok(slip.x === 0 && Math.abs(slip.y - PART_TOP) < 1e-9 && Math.abs(slip.width - 210 * MM) < 1e-9 && Math.abs(slip.height - 105 * MM) < 1e-9, `${name}: 210 x 105 mm at the foot`);
    for (const t of slip.texts) assert.ok(t.x >= 5 * MM - 0.01 && t.x + t.width <= 205 * MM + 0.01 && t.y - t.size > PART_TOP && t.y + 0.22 * t.size <= PAGE_HEIGHT - 5 * MM + 0.01, `${name}: «${t.text}» stays in the payment part`);
  }

  // 3. Every row exactly once, whole, and in the order of the document.
  const order = [];
  for (const t of all) if (t.ref?.id !== undefined && order.at(-1) !== t.ref.id) order.push(t.ref.id);
  const expected = [...model.headTexts.map((t) => t.id), ...model.rows.filter((x) => x.kind !== 'page_break').map((x) => x.id), ...model.footTexts.map((t) => t.id)];
  const blank = new Set([...model.headTexts, ...model.rows.filter((x) => x.kind === 'text'), ...model.footTexts].filter((x) => x.body.trim() === '').map((x) => x.id));
  assert.deepEqual(order, expected.filter((id) => !blank.has(id)), `${name}: every row once and in order`);
  const said = new Map();
  for (const t of all) if (t.ref?.id !== undefined && (t.ref.field === undefined || t.ref.field === 'description')) said.set(t.ref.id, (said.get(t.ref.id) ?? '') + t.text);
  for (const x of [...model.rows, ...model.headTexts, ...model.footTexts]) {
    const want = x.kind === 'line' ? x.description : x.kind === 'group' ? x.label + (x.reference ?? '') : x.kind === 'subtotal' ? (x.label?.trim() ? x.label : sheetWords(model.locale).subtotal) : x.body;
    if (want !== undefined) assert.equal(squash(said.get(x.id) ?? ''), squash(want), `${name}: ${x.id} is printed whole`);
  }
  for (const [field, value] of [['intro', model.intro], ['outro', model.outro]]) {
    assert.equal(squash(all.filter((t) => t.ref?.kind === field).map((t) => t.text).join('')), squash(value ?? ''), `${name}: ${field}`);
  }
  for (const l of model.rows.filter((x) => x.kind === 'line')) {
    assert.deepEqual(all.filter((t) => t.ref?.id === l.id && t.ref.field === 'amount').map((t) => t.text), [money(l.amountMinor)], `${name}: the amount of ${l.id} once`);
  }

  // 4. The carry-over: at the foot and the top of a broken table, the exact sum of what stands before it.
  let run = 0;
  let foot = null;
  for (const p of pages) {
    const ts = textsOf(p);
    const carry = (f) => ts.filter((t) => t.ref?.kind === 'carry' && t.ref.field === f && /\d/.test(t.text)).map((t) => parse(t.text));
    assert.deepEqual(carry('top'), foot === null ? [] : [foot], say('the top repeats the foot of the page before', p.number));
    if (foot !== null) assert.equal(foot, run, say('Übertrag is the sum of the amounts before it', p.number));
    run += ts.filter((t) => t.ref?.kind === 'line' && t.ref.field === 'amount').reduce((s, t) => s + parse(t.text), 0);
    const f = carry('foot');
    foot = f.length === 1 ? f[0] : null;
  }
  assert.equal(foot, null, `${name}: no Übertrag after the last row`);

  // 5. The totals stand on one page, below the table, and say the document's own figures.
  const totals = all.filter((t) => t.ref?.kind === 'totals');
  if (!tall) assert.equal(new Set(totals.map((t) => t.page)).size, 1, `${name}: the totals are never split`);
  const figure = (f) => totals.filter((t) => t.ref.field === f && t.x + t.width > PAGE_WIDTH - 49).map((t) => t.text);
  assert.deepEqual([figure('net'), figure('total')], [[money(model.netMinor)], [money(model.totalMinor)]], `${name}: net and total`);
  for (const v of model.vat) assert.deepEqual(figure(`vat:${v.kind}:${v.rateBp}`), [money(v.taxMinor)], `${name}: the tax of ${v.rateBp}`);

  // 6. A head never stands alone at the foot of a page; a broken run keeps two lines on each side.
  model.rows.forEach((x, i) => {
    if (x.kind !== 'group') return;
    const next = model.rows.slice(i + 1).find((y) => y.kind !== 'page_break');
    if (next === undefined) return;
    const pageOf = (id, at) => all.filter((t) => t.ref?.id === id).at(at)?.page;
    if (pageOf(next.id, 0) === undefined) return; // a text without a word
    assert.equal(pageOf(x.id, -1), pageOf(next.id, 0), `${name}: the head ${x.id} stays with what it leads to`);
  });
  const lead = new Map();
  for (const t of all.filter((u) => ['description', 'item_number', 'supply', undefined].includes(u.ref?.field) && u.ref?.id !== undefined)) {
    const key = `${t.ref.id}`;
    const m = lead.get(key) ?? new Map();
    m.set(t.page, (m.get(t.page) ?? new Set()).add(t.y));
    lead.set(key, m);
  }
  for (const [id, m] of lead) {
    if (m.size < 2) continue;
    for (const [page, ys] of m) assert.ok(ys.size >= 2, `${name}: ${id} leaves ${ys.size} line alone on page ${page}`);
  }
  // 8. A manual break starts a page.
  model.rows.forEach((x, i) => {
    if (x.kind !== 'page_break' || i === 0) return;
    let j = i - 1;
    while (j >= 0 && (model.rows[j].kind === 'group' || model.rows[j].kind === 'page_break')) j -= 1;
    const before = model.rows[j];
    const after = model.rows.slice(j + 1).find((y) => y.kind !== 'page_break');
    if (before === undefined || after === undefined || !model.rows.slice(j + 1, i + 1).some((y) => y.kind === 'page_break')) return;
    const end = all.filter((t) => t.ref?.id === before.id).at(-1).page;
    assert.ok(all.find((t) => t.ref?.id === after.id).page > end, `${name}: the break ${x.id} starts a page`);
  });
  return pages;
}

test('240 synthetic documents: every rule of the sheet holds on every page', () => {
  let pages = 0;
  for (let seed = 1; seed <= 240; seed += 1) pages += check(document(seed), `document ${seed}`).length;
  assert.ok(pages > 800, `the documents are long enough to break (${pages} pages)`);
});

test('edges: one line, no line, 400 lines, a description of 6000 characters, a text longer than a page', () => {
  const base = document(3);
  const line = (i, description = 'Beratung') => ({ kind: 'line', id: `l${i}`, position: i, description, itemNumber: null, quantityMilli: 1000, unit: 'Std', unitPriceMinor: 12000, priceOpen: false, amountMinor: 12000, rateBp: NORMAL, supply: null, optional: false });
  const model = (rows, extra = {}) => {
    const net = rows.filter((x) => x.kind === 'line').reduce((s, l) => s + l.amountMinor, 0);
    const taxMinor = Math.round(net * 0.081);
    return { ...base, payment: payment('CHF'), paymentNote: null, headTexts: [], footTexts: [], rows, netMinor: net, taxMinor, totalMinor: net + taxMinor, vat: [{ kind: 'output', rateBp: NORMAL, netMinor: net, taxMinor }], ...extra };
  };
  assert.equal(check(model([line(1)]), 'one line').length, 1);
  check(model([]), 'no line');
  check(model(Array.from({ length: 400 }, (_, i) => line(i + 1))), '400 lines');
  check(model([line(1, words(rng(9), 6000)), line(2)]), '6000 characters');
  check(model([line(1), { kind: 'text', id: 't', body: words(rng(5), 14000) }, line(2)]), 'a text longer than a page');
  check(model([line(1)], { footTexts: [{ id: 'f', body: words(rng(6), 12000) }] }), 'a closing text longer than a page');
  check(model([{ kind: 'page_break', id: 'b0' }, line(1), { kind: 'page_break', id: 'b1' }, { kind: 'page_break', id: 'b2' }, line(2), { kind: 'group', id: 'g', label: 'Auftrag', reference: null }, { kind: 'page_break', id: 'b3' }, line(3), { kind: 'page_break', id: 'b4' }]), 'breaks at the start, twice, below a head and at the end');
});

// --- Every drawn field, with too much, with one word that has no blank in it, and with nothing ------------------------

/** The least size a text is set in: 7.5 pt on the page, 6 pt for the headings of the receipt (Style Guide QR-bill v1.1, p. 5). */
const FLOOR = { page: 7, slip: 6 };
/** A text whose every word is its own, so that a lost one is found wherever it was lost. */
const tagged = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i}${'xyz'.slice(i % 3)}`).join(' ');
const FIELDS = {
  title: (m, v) => ({ ...m, title: v }),
  'sender.name': (m, v) => ({ ...m, sender: { ...m.sender, name: v } }),
  'sender.address': (m, v) => ({ ...m, sender: { ...m.sender, address: [v, '8400 Winterthur'] } }),
  'sender.right': (m, v) => ({ ...m, sender: { ...m.sender, right: ['CHE-123.456.788 MWST', v] } }),
  recipient: (m, v) => ({ ...m, recipient: [v, 'Musterstrasse 5', '8000 Zürich'] }),
  fact: (m, v) => ({ ...m, facts: [...m.facts, { label: 'Ihre Referenz', value: v }] }),
  intro: (m, v) => ({ ...m, intro: v }),
  headText: (m, v) => ({ ...m, headTexts: [{ id: 'h', body: v }] }),
  footText: (m, v) => ({ ...m, footTexts: [{ id: 'f', body: v }] }),
  outro: (m, v) => ({ ...m, outro: v }),
  footer: (m, v) => ({ ...m, footerLines: [v] }),
  paymentNote: (m, v) => ({ ...m, payment: null, paymentNote: v }),
  reason: (m, v) => ({ ...m, vat: [m.vat[0], { kind: 'zero', rateBp: 0, reason: v, netMinor: 100, taxMinor: 0 }] }),
  'group.label': (m, v) => row(m, 'g', { label: v }),
  'group.reference': (m, v) => row(m, 'g', { reference: v }),
  'subtotal.label': (m, v) => row(m, 's', { label: v }),
  'text.body': (m, v) => row(m, 't', { body: v }),
  'line.description': (m, v) => row(m, 'l1', { description: v }),
  'line.unit': (m, v) => row(m, 'l1', { unit: v }),
  'line.itemNumber': (m, v) => row(m, 'l1', { itemNumber: v }),
  'line.supply': (m, v) => row(m, 'l1', { supply: v }),
};
const row = (m, id, patch) => ({ ...m, rows: m.rows.map((x) => (x.id === id ? { ...x, ...patch } : x)) });

test('every drawn field: too long, one unbroken word, two lines, empty: all words stand on the pages, nothing shrinks', () => {
  const line = (i) => ({ kind: 'line', id: `l${i}`, position: i, description: `Beratung ${i}`, itemNumber: null, quantityMilli: 1000, unit: 'Std', unitPriceMinor: 12000, priceOpen: false, amountMinor: 12000, rateBp: NORMAL, supply: null, optional: false });
  const base = {
    ...document(3), draft: false, locale: 'de-CH', title: null, payment: payment('CHF'), paymentNote: null, intro: null, outro: null, headTexts: [], footTexts: [], footerLines: [],
    rows: [{ kind: 'group', id: 'g', label: 'Auftrag', reference: null }, line(1), { kind: 'text', id: 't', body: 'Text' }, { kind: 'subtotal', id: 's', label: null }, ...Array.from({ length: 9 }, (_, i) => line(i + 2))],
    netMinor: 120000, taxMinor: 9720, totalMinor: 129720, vat: [{ kind: 'output', rateBp: NORMAL, netMinor: 120000, taxMinor: 9720 }],
  };
  const values = { long: tagged('Wort', 900), 'over a line': tagged('Teil', 40), unbroken: 'Q'.repeat(3000), 'two lines': 'Erste Zeile\nZweite Zeile', empty: '', blank: '  ' };
  for (const [field, put] of Object.entries(FIELDS)) {
    for (const [how, value] of Object.entries(values)) {
      const name = `${field}, ${how}`;
      const model = put(base, value);
      const pages = check(model, name, field === 'reason' && how !== 'over a line');
      // Every word that went in stands on a page: the texts of one place, read one after the other.
      const places = new Map();
      for (const t of pages.flatMap(textsOf)) {
        if (t.ref?.kind === 'footer' && t.text === printable(model.sender.name)) continue;
        assert.ok(t.size >= FLOOR.page, `${name}: «${t.text}» is set in ${t.size} pt`);
        const key = `${t.ref?.kind}|${t.ref?.id}|${t.ref?.field}|${t.ref?.kind === 'sender' ? t.gray : t.ref?.kind === 'totals' && /^-?[\d']+\.\d\d$/.test(t.text)}`;
        places.set(key, (places.get(key) ?? '') + squash(t.text));
      }
      const said = [...places.values()];
      const want = squash(value);
      assert.ok(said.some((x) => x.includes(want)), `${name}: every word is printed`);
      // And nothing else was lost to it: the other words of the document stand there too.
      for (const word of ['AtelierFeldmannGmbH', 'Müller&SöhneAG', 'CHE-123.456.788MWST', 'R-2026-0001', 'Beratung10', 'Auftrag']) {
        if (said.some((x) => x.includes(word)) || (field === 'sender.name' && word.startsWith('Atelier')) || (field === 'recipient' && word.startsWith('Müller')) || (field === 'group.label' && word === 'Auftrag')) continue;
        assert.fail(`${name}: «${word}» is missing`);
      }
    }
  }
});

test('the payment part keeps every letter of ordinary names and addresses; what it must shorten it names', () => {
  const model = (creditor, debtor, extra = {}) => ({ ...document(3), payment: { ...payment('CHF'), creditor, debtor, ...extra } });
  const party = (name, street, place) => ({ name, street, place });
  const slipOf = (m) => layoutSheet(m).at(-1).ops.find((o) => o.op === 'payment_part');
  const wordsOf = (slip) => slip.texts.map((t) => squash(t.text)).join('');
  // The longest the QR-bill allows (70, 70 and 16, 16 and 35 characters), in ordinary letters.
  const long = party('Genossenschaft für nachhaltige Holzverarbeitung und Innenausbau Lausen', 'Obere Bahnhofstrasse beim alten Zeughaus Hinterhaus zweiter Stock Tor 128a', '8400 Winterthur');
  const whole = slipOf(model(long, long));
  assert.deepEqual(whole.shortened, []);
  assert.equal(wordsOf(whole).split(squash(long.name)).length, 5, 'both names, on both sides');
  const wide = party('W'.repeat(70), 'M'.repeat(70), `8400 ${'W'.repeat(35)}`);
  const cut = slipOf(model(wide, wide));
  assert.ok(cut.shortened.includes('receipt'), 'shortened, and it says so');
  for (const t of [...whole.texts, ...cut.texts]) assert.ok(t.size >= FLOOR.slip, `«${t.text}» is set in ${t.size} pt`);
  const procedure = slipOf(model(long, long, { procedures: [{ name: 'eBill', rest: `B/${'w'.repeat(92)}@example.ch` }] }));
  assert.deepEqual(procedure.shortened, ['procedures']);
  assert.ok(procedure.texts.some((t) => t.text.endsWith('...')));
});

test('a word wider than its column is broken, never cut, and a line never exceeds its width', () => {
  const r = rng(77);
  for (let i = 0; i < 200; i += 1) {
    const text = words(r, 1 + Math.floor(r() * 500)) + 'W'.repeat(Math.floor(r() * 200));
    const width = 40 + r() * 400;
    const lines = wrap(text, width, 9);
    for (const l of lines) assert.ok(textWidth(l, 9) <= width + 1e-9 || [...l].length === 1);
    assert.equal(lines.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
  }
});
