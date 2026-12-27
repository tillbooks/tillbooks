// @ts-nocheck
/**
 * F01: a list as a PDF is whole. Every row is on some page above the foot, no figure is broken or cut at the right edge,
 * a name with letters Helvetica lacks is printed as it is, and codes, days and filters are words. Everybody is invented.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { renderPdf, renderCsv } from '../../dist/core/reportbuilder/render.js';
import { CODE_WORDS } from '../../dist/core/reportbuilder/words.js';
import { textWidth } from '../../dist/core/sales/sheet/text.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const WIN = new TextDecoder('windows-1252');
/** The texts of a file, page by page: where each stands and how wide it is. Embedded letters are read through ToUnicode. */
function read(pdf) {
  const raw = Buffer.from(pdf).toString('latin1');
  const letters = new Map([...raw.matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4})>/g)].filter((m) => m[1] !== '0000').map((m) => [m[1], String.fromCodePoint(parseInt(m[2], 16))]));
  return [...raw.matchAll(/stream\n(BT|0?\.?\d+ G)([^]*?)\nendstream/g)].map((m) =>
    [...(m[1] + m[2]).matchAll(/BT [\d.]+ g ([\d.-]+) ([\d.-]+) Td (.*) ET/g)].map(([, x, y, shown]) => {
      let text = '';
      let size = 0;
      for (const s of shown.matchAll(/\/F(\d) ([\d.]+) Tf (?:\(((?:\\.|[^\\)])*)\)|<([0-9A-F]*)>) Tj/g)) {
        size = Number(s[2]);
        text += s[3] !== undefined ? WIN.decode(Buffer.from(s[3].replace(/\\(.)/g, '$1'), 'latin1')) : s[4].match(/.{4}/g).map((g) => letters.get(g)).join('');
      }
      return { x: Number(x), y: Number(y), size, text, right: Number(x) + textWidth(text, size) };
    }),
  );
}
const meta = { workspaceName: 'Seeblick Kaffee GmbH', reportName: 'Offene Posten', filterSummary: '', ranAt: '24.12.2026, 09:15' };
const col = (key, label, type) => ({ key, label, type });
const flat = (pages) => pages.flat().map((t) => t.text);

test('120 rows stand on as many pages as they need, each with the column names and its number', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ name: `Kundin ${String(i + 1).padStart(3, '0')}`, open: (i + 1) * 100 }));
  const pages = read(renderPdf({ columns: [col('name', 'Kunde', 'text'), col('open', 'Offen', 'money')], rows, meta, emptyLabel: '' }));
  assert.equal(pages.length, 3);
  assert.deepEqual(flat(pages).filter((t) => t.startsWith('Kundin')), rows.map((r) => r.name));
  pages.forEach((page, i) => {
    assert.deepEqual([page.filter((t) => t.text === 'Kunde').length, page.filter((t) => t.text === `Seite ${i + 1} von 3`).length], [1, 1]);
    const foot = page.find((t) => t.text.startsWith('Seite ')).y;
    for (const t of page) assert.ok(t.text.startsWith('Seite ') || (t.y > foot + 8 && t.y < 842), `${t.text} at ${t.y}`);
  });
  const one = read(renderPdf({ columns: [col('name', 'Kunde', 'text')], rows: rows.slice(0, 3), meta, emptyLabel: '' }));
  assert.equal(flat(one).some((t) => t.startsWith('Seite')), false, 'a single page has no number');
});

test('nothing leaves the page at the right, a long text wraps whole, and a figure or a day never breaks', () => {
  const long = 'Verein für gemeinschaftliche Werkstätten und offene Ateliers im hinteren Oberland';
  const columns = [col('a', 'Kunde', 'text'), col('d', 'Fällig am', 'date'), col('b', 'Ort', 'text'), ...Array.from({ length: 5 }, (_, i) => col(`m${i}`, `Betrag ${i}`, 'money'))];
  const row = { a: long, b: long, d: '2026-12-24', ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`m${i}`, -123456789 - i])) };
  const texts = read(renderPdf({ columns, rows: [row, row], meta, emptyLabel: '' })).flat();
  for (const t of texts) assert.ok(t.x >= 40 && t.right <= 595.28 - 39.5, `${t.text} ends at ${t.right}`);
  for (let i = 0; i < 5; i += 1) assert.equal(texts.filter((t) => t.text === `-1'234'567.${89 + i}`).length, 2, `Betrag ${i}`);
  assert.equal(texts.filter((t) => t.text === '24.12.2026').length, 2);
  const firstCell = texts.filter((t) => t.x === 40 && t.size < 9).map((t) => t.text).join(' ');
  assert.ok(firstCell.replace(/ /g, '').includes((long + long).replace(/ /g, '')), 'every letter of the name is there');
});

test('figures end under each other', () => {
  const rows = [5, 1234500, -99].map((m) => ({ m }));
  const ends = read(renderPdf({ columns: [col('m', 'Offen', 'money')], rows, meta, emptyLabel: '' })).flat().filter((t) => /\.\d\d$/.test(t.text)).map((t) => t.right.toFixed(1));
  assert.equal(ends.length, 3);
  assert.equal(new Set(ends).size, 1);
});

test('one row longer than a page goes on over the next, whole', () => {
  const note = Array.from({ length: 150 }, (_, i) => `Zeile ${i + 1}`);
  const pages = read(renderPdf({ columns: [col('n', 'Notiz', 'text')], rows: [{ n: note.join('\n') }, { n: 'danach' }], meta, emptyLabel: '' }));
  assert.ok(pages.length >= 3);
  assert.deepEqual(flat(pages).filter((t) => t.startsWith('Zeile') || t === 'danach'), [...note, 'danach']);
});

test('letters Helvetica lacks are printed as they are, and brackets and backslashes stay', () => {
  const names = ['Łukasz Dvořák', 'Ana Kovačević', 'Müller (Söhne) \\ Co', 'Çelik & Ğ'];
  assert.deepEqual(flat(read(renderPdf({ columns: [col('n', 'Name', 'text')], rows: names.map((n) => ({ n })), meta, emptyLabel: '' }))).filter((t) => names.includes(t)), names);
});

test('an empty list says so, and the same input is the same file', () => {
  const input = { columns: [col('n', 'Name', 'text')], rows: [], meta, emptyLabel: 'Keine Daten für diese Filter' };
  assert.ok(flat(read(renderPdf(input))).includes('Keine Daten für diese Filter'));
  assert.ok(renderPdf(input).equals(renderPdf(input)));
});

test('reports_run: 120 contacts, the role, the filter and the time in words; the CSV keeps the codes', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Seeblick GmbH', 'lp-ws');
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  for (let i = 0; i < 120; i += 1) assert.equal(call('create_contact', { partyRole: i === 0 ? 'vendor' : 'customer', name: `Kontakt ${String(i).padStart(3, '0')}`, idempotencyKey: `lp-${i}` }).ok, true);
  const run = (format) => {
    const saved = call('reports_save', { name: `Kundschaft ${format}`, source: 'contacts', columns: ['name', 'partyRole'], filters: [{ field: 'partyRole', op: 'eq', value: 'customer' }], format, idempotencyKey: `lp-s-${format}` });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const done = call('reports_run', { reportId: saved.report.reportId ?? saved.report.id, idempotencyKey: `lp-r-${format}` });
    assert.equal(done.ok, true, JSON.stringify(done));
    return Buffer.from(done.contentBase64, 'base64');
  };
  const texts = flat(read(run('pdf')));
  assert.equal(texts.filter((t) => t.startsWith('Kontakt ')).length, 119);
  assert.equal(texts.filter((t) => t === 'Kunde').length, 119);
  assert.ok(texts.includes('Rolle ist Kunde'), texts.slice(0, 5).join(' | '));
  assert.ok(texts.some((t) => /^Seeblick GmbH, \d\d\.\d\d\.\d{4}, \d\d:\d\d$/.test(t)), texts.slice(0, 5).join(' | '));
  assert.match(run('csv').toString('utf8'), /Kontakt 001,customer\r\n/);
});

test('the head says each filter as it worked: money in francs from a number or a text, yes or no, a day, an empty value', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Seeblick GmbH', 'lp-f');
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  let n = 0;
  const head = (source, columns, filter) => {
    n += 1;
    const saved = call('reports_save', { name: 'Liste', source, columns, filters: [filter], format: 'pdf', idempotencyKey: `lf-s-${n}` });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const run = call('reports_run', { reportId: saved.report.reportId ?? saved.report.id, idempotencyKey: `lf-r-${n}` });
    assert.equal(run.ok, true, JSON.stringify(run));
    return flat(read(Buffer.from(run.contentBase64, 'base64')))[2];
  };
  const orders = (filter) => head('sales_orders', ['number', 'totalMinor'], filter);
  assert.equal(orders({ field: 'totalMinor', op: 'gt', value: 10000 }), 'Total über 100.00');
  assert.equal(orders({ field: 'totalMinor', op: 'lt', value: '10000' }), 'Total unter 100.00');
  assert.equal(orders({ field: 'toInvoice', op: 'eq', value: 'true' }), 'Zu fakturieren ist ja');
  assert.equal(orders({ field: 'orderDate', op: 'on_or_before', value: '2026-12-24' }), 'Bestelldatum bis 24.12.2026');
  assert.equal(head('contacts', ['name'], { field: 'partyRole', op: 'neq', value: '' }), 'Rolle ist nicht leer');
  assert.equal(head('contacts', ['name'], { field: 'partyRole', op: 'eq', value: 'constructor' }), 'Rolle ist constructor');
});

test('columns never touch, a long name of a figure column wraps, and a long head goes on over the next page', () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ a: `Kundin mit einem ziemlich langen Namen ${i}`, m: 123456789, b: 'Ort im hinteren Oberland', k: -5, d: '2026-12-24' }));
  const columns = [col('a', 'Kunde', 'text'), col('m', 'Vereinbarter Betrag für alle Lieferungen des laufenden Jahres samt Zuschlägen', 'money'), col('b', 'Ort', 'text'), col('k', 'Kosten', 'money'), col('d', 'Fällig am', 'date')];
  const pages = read(renderPdf({ columns, rows, meta, emptyLabel: '' }));
  const body = pages.flat().filter((t) => t.y < 780);
  assert.ok(body.every((t) => t.size >= 8), `letters of ${Math.min(...body.map((t) => t.size))} points`);
  for (const t of body) for (const o of body) if (o !== t && Math.abs(o.y - t.y) < 0.1 && o.x >= t.x) assert.ok(o.x - t.right > 9, `${t.text} | ${o.text}`);
  const words = Array.from({ length: 900 }, (_, i) => `Wort${i}`);
  const long = read(renderPdf({ columns, rows, meta: { ...meta, reportName: words.join(' '), filterSummary: 'Ort ist Seeblick' }, emptyLabel: '' }));
  const said = flat(long).join(' ');
  assert.ok(words.every((w) => said.includes(w)) && said.includes('Ort ist Seeblick') && said.includes('09:15'));
  for (const page of long) for (const t of page) assert.ok(t.y > 25, `${t.text} at ${t.y}`);
  const named = long.findIndex((page) => page.some((t) => t.text === 'Kosten'));
  assert.ok(long[named].some((t) => t.text.startsWith('Kundin')), 'the names stand above a row');
});

test('the words on paper are those of the page a column comes from', () => {
  const at = { 'vendor_bills.status': ['Bills', 'bills.status'], 'sales_orders.status': ['SalesOrders', 'so.status'], 'sales_orders.paymentStatus': ['SalesOrders', 'so.payment'], 'retainers.status': ['Time', 'retainer.status'], 'recurring_schedules.status': ['Recurring', 'recurring.status'], 'recurring_schedules.interval': ['Recurring', 'recurring.interval'], 'contacts.partyRole': ['Contacts', 'contact.role'], 'contacts.kind': ['Contacts', 'contact.kind'] };
  for (const [key, [surface, path]] of Object.entries(at)) {
    const messages = JSON.parse(readFileSync(new URL(`../../app/src/surfaces/${surface}/messages.de-CH.json`, import.meta.url), 'utf8'));
    const words = path.split('.').reduce((o, k) => o[k], messages);
    for (const [code, word] of Object.entries(CODE_WORDS[key])) assert.equal(word, words[code], `${key} ${code}`);
  }
  assert.equal(renderCsv({ columns: [col('m', 'Offen', 'money')], rows: [{ m: 12345 }], meta, emptyLabel: '' }).toString('utf8').includes('12345'), true);
});
