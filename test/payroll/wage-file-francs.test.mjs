// The wage file reader (docs/planning/lohn-wage-file-reader.md): in francs a file is read as its writer meant it, or refused with
// its row. «6000» was once offered for booking as CHF 60.00 (FLOWS-2312, «Geld 7»), and five critics found files whose
// unquoted comma moved a row and booked the neighbour in silence. All data is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { savePayrollMapping, mergeColumnMap } from '../../dist/core/payroll/mappings.js';
import { wageJournalPost, parseFrancs, wageTable } from '../../dist/core/payroll/index.js';
import { decodeWageFile, parseWageFile } from '../../dist/core/payroll/wageFileReader.js';
import { uploadFile } from '../../dist/core/files/index.js';
import { setup } from './support.mjs';

const FRANCS = { account_number: 'Konto', debit: 'Soll', credit: 'Haben' };
const RAPPEN = { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' };
let n = 0;

function preview(t, csv, over = {}) {
  n += 1;
  const bytes = typeof csv === 'string' ? Buffer.from(csv, 'utf8') : csv;
  const up = uploadFile(t.ctx, { contentBase64: bytes.toString('base64'), mime: 'text/csv', filename: 'lohn.csv', title: `lohn-${n}`, idempotencyKey: `up-${n}` });
  assert.equal(up.ok, true, JSON.stringify(up));
  return wageJournalPost(t.ctx, { fileRef: up.file.id, entryDate: '2026-07-25', idempotencyKey: `wj-${n}`, ...over });
}
const total = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.preview.totalDebitMinor;
};
const entries = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.ctx.workspaceId).n;
/** The reader alone: its lines as account, debit, credit, cost centre; or its refusal. */
const read = (csv, map = FRANCS, saved = false) => {
  const r = parseWageFile(typeof csv === 'string' ? Buffer.from(csv, 'utf8') : csv, map, saved);
  return r.ok ? r.lines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor, l.costCenter ?? '']) : r.error;
};
const WAGE = [['5000', 600000, 0, ''], ['2260', 0, 600000, '']];

test('semicolon and tab files are read, in every way an amount is written', () => {
  const t = setup();
  for (const [text, minor] of [
    ['6000', 600000], ['6000.00', 600000], ['6000,00', 600000], ['6000.5', 600050], ["6'000.00", 600000], ['6\u2019000.05', 600005], ["1'234'567.89", 123456789],
    ['6 000.00', 600000], ['6,000.00', 600000], ['6.000,00', 600000], ['6000.-', 600000], ['6000.\u2013', 600000], [' 6000.00 ', 600000], ['"6000.00"', 600000],
  ]) {
    for (const sep of [';', '\t']) {
      const r = preview(t, ['Konto,Soll,Haben', `5000,§,`, `2260,,§`].map((l) => l.replaceAll(',', sep).replace('§', text)).join('\n'), { columnMap: FRANCS });
      assert.equal(total(r), minor, text);
      assert.equal(r.preview.amountUnit, 'francs', 'the preview says how the file was read');
    }
  }
});

test('ordinary files: a zero written out, a dash, texts, a date, a cost centre, a byte order mark, sep=, Windows line ends', () => {
  for (const csv of [
    'Konto;Soll;Haben\n5000;6000.00;0.00\n2260;0.00;6000.00\n',
    'Konto;Soll;Haben\n5000;6000;0\n2260;0;6000\n',
    'Konto;Soll;Haben\n5000;6000.00;-\n2260;"-";6000.00\n',
    'Konto;Soll;Haben\r5000;6000;\r2260;;6000\r',
    '#;Konto;Soll;Haben\n1;5000;6000;\n2;2260;;6000\n',
    '#;Lohnlauf Mai;;\n"#";"Konto";"Soll";"Haben"\n1;5000;6000;\n2;2260;;6000\n',
    '\uFEFFsep=;\r\nKonto;Soll;Haben;Text\r\n5000;6000.00;;Lohn, Mai\r\n2260;;6000.00;Lohn, Mai\r\n;;;\r\n',
    '# Lohnlauf\n\n"Konto";"Soll";"Haben";"Text"\n"5000";"6000.00";"";"a;b ""c"""\n"2260";"";"6000.00";"d"\n# Ende\n',
    'Datum;Konto;Soll;Haben\n31.07.2026;5000;6000;\n31.07.2026;2260;;6000\n',
    'Konto;Text;Soll;Haben\n5000;"Lohn; Mai";6000.00;\n2260;"Lohn Mai";;6000.00\n',
    '"Konto","Soll","Haben"\n"5000","6,000.00",""\n"2260","","6,000.00"\n',
    '"Konto","Soll","Haben"\n"5000","6000.00",\n"2260",,"6000.00"\n',
  ]) assert.deepEqual(read(csv), WAGE, csv);
  assert.deepEqual(read('KST;Konto;Soll;Haben\n10;5000;6000;\n10;2260;;6000\n', { ...FRANCS, cost_center: 'KST' }), [['5000', 600000, 0, '10'], ['2260', 0, 600000, '10']]);
  const dated = parseWageFile(Buffer.from('Datum;Konto;Soll;Haben\n31.7.2026;5000;6000;\n2026-07-31;2260;;6000\n'), { ...FRANCS, date: 'Datum' });
  assert.deepEqual(dated.lines.map((l) => l.date), ['2026-07-31', '2026-07-31']);
});

test('a file an old Excel wrote: Windows-1252 is read as what it is', () => {
  const csv = Buffer.from('Konto;Betr\u00e4ge Soll;Haben\n5000;6\x92000.00;\n2260;;6\x92000.00\n', 'latin1');
  assert.deepEqual(read(csv, { ...FRANCS, debit: 'Betr\u00e4ge Soll' }), WAGE);
  assert.equal(decodeWageFile(Buffer.from('Betr\u00e4ge')), 'Betr\u00e4ge');
  const text = '\uFEFFKonto\tSoll\tHaben\r\n5000\t6000.00\t\r\n2260\t\t6000.00\r\n';
  assert.deepEqual(read(Buffer.from(text, 'utf16le')), WAGE, 'what Excel calls Unicode-Text');
  assert.deepEqual(read(Buffer.from(text, 'utf16le').swap16()), WAGE);
});

test('an amount that can be read two ways, or not at all, is refused with its row and books nothing', () => {
  const t = setup();
  const before = entries(t);
  for (const text of ['6,000', '6.000', '6000.123', "60'00", "6'00.00", '6,00,000.00', "6'000,000.00", 'sechstausend', '000.00', '06000', '1e3', 'CHF', 'CHF 6000', '-6000', '--', '6000.0.0', '99999999999999999']) {
    const r = preview(t, `Konto;Soll;Haben\n5000;${text};\n2260;;${text}\n`, { columnMap: FRANCS, confirm: true });
    assert.deepEqual([r.error, r.row, r.line, r.value], ['invalid_amount', 1, 2, text], text);
  }
  assert.equal(entries(t), before);
});

test('a comma file in francs: every filled cell in quotes, or refused, without an exception', () => {
  const t = setup();
  const before = entries(t);
  for (const csv of [
    'Konto,Soll,Haben\n5000,6000.00,0.00\n2260,0.00,6000.00\n',
    'Konto,Soll,Haben\n5000,6000,\n2260,,6000\n',
    'Konto,Soll,Haben\n5000,6,000,,\n2260,,6,000\n',
    '"Konto","Soll","Haben"\n5000,"6000.00",\n2260,,"6000.00"\n',
    'Konto,Soll,Haben\n"5000","6000.00",\n"2260",,"6000.00"\n',
    // The files of the five critics.
    'Konto,Soll FW,Soll,Haben FW,Haben,Text\n5000,USD 1,150.00,920.00,0,0\n2260,0,0,USD 1,150.00,920.00\n',
    'Konto,Soll Std,Soll,Haben Std,Haben,Text\n5000,160,50,sFr. 6000.00,,\n2260,,,160,50,sFr. 6000.00\n',
    'Konto,Soll Satz,Soll,Haben Satz,Haben,Text\n5700,5,30,"318.00",0,0\n2270,0,0,5,30,"318.00"\n',
    'Konto,Text,Soll Vormonat,Haben Vormonat,Soll,Haben,Notiz\n5000,Lohn, Mai,6000.00,0,6000.00,0\n2260,Lohn, Mai,0,6000.00,0,6000.00\n',
    'Soll,Haben,Text,Konto,Beleg\n6000.00,,Umbuchung 5000, 5700,5000\n,6000.00,,2260,B2\n',
    'Konto,Std Soll,Soll,Std Haben,Haben,Text\n5000,,5,"20.00",,\n2260,,,,5,"20.00"\n',
    'Konto,Satz Soll,Soll,Satz Haben,Haben,Text\n5000,,6000.00,,,\n5700,5.3,1.1,640.00,,\n2260,,,,6000.00,\n2270,,,5.3,1.1,640.00\n',
  ]) {
    const r = preview(t, csv, { columnMap: FRANCS, confirm: true });
    assert.equal(r.error, 'comma_without_quotes', csv);
    assert.match(r.hint, /semicolons/);
  }
  assert.equal(entries(t), before);
});

test('every row has the cells of the header, and quotes stand where they belong', () => {
  const r = read('Konto;Soll;Haben;KST\n5000;6000.00;0.00;10\n2260;0.00;6000.00\n');
  assert.deepEqual([r.error, r.row, r.line, r.cells, r.columns], ['row_length', 2, 3, 3, 4]);
  assert.equal(read('Konto;Soll;Haben\n5000;6000;;\n2260;;6000\n').error, 'row_length');
  for (const bad of ['5000;"6000"x;', '5000;60"00;', '5000;"6000;', '5000; "6000";']) assert.equal(read(`Konto;Soll;Haben\n${bad}\n2260;;6000\n`).error, 'invalid_quotes', bad);
  assert.equal(read('Konto;Soll\tCHF;Haben\n5000;6000;\n2260;;6000\n').error, 'separator_unclear');
});

test('a text without quotes before a column that is read is refused, whatever the lines end in', () => {
  const map = FRANCS;
  // The row moved (one semicolon in the text): 1020 would be booked, 5000 is true. No way of ending a line makes it readable.
  for (const csv of [
    'Soll;Haben;Text;Gegenkonto;Konto;Bemerkung\n6000.00;;Lohn; Dez;1020;5000\n;6000.00;Lohn;5000;1020;x\n',
    'Soll;Haben;Text;Gegenkonto;Konto;Bemerkung;\n6000.00;;Lohn; Dez;1020;5000;\n;6000.00;Lohn;5000;1020;x;\n',
    'Soll;Haben;Text;Gegenkonto;Konto;Beleg;\n6000.00;;Lohn; Dez;1020;5000;\n;6000.00;Lohn; Dez;5000;1020;7\n',
    'Soll;Haben;Text;Gegenkonto;Konto;Beleg;Notiz\n6000.00;;Lohn; Dez;1020;5000;\n;6000.00;Lohn; Dez;5000;1020;7\n',
    'Haben;Text;Gegenkonto;Konto;Notiz;Soll\n;Lohn;1020;5000;;6000.00\n6000.00;Lohn; 5700;2260;Rest;\n',
    'Konto;Text;Soll;Haben\n5000;Lohn Mai;6000.00;\n2260;Lohn Mai;;6000.00\n',
  ]) {
    const r = read(csv, map);
    assert.deepEqual([r.error, r.row, r.line, r.header], ['text_before_column', 1, 2, 'Text'], csv);
  }
  // The same before a cost centre, a date or a project: no balance would notice.
  for (const c of ['cost_center', 'date', 'project']) {
    const r = read('Konto;Soll;Haben;Text;Feld;Beleg\n5000;6000.00;;Team 200; 200;100\n2260;;6000.00;a;100;b\n', { ...map, [c]: 'Feld' });
    assert.equal(r.error, 'text_before_column', c);
  }
  // A lone dash is a text here, and so is a word under Soll, which is told as the amount it was meant to be.
  assert.deepEqual(((r) => [r.error, r.line, r.header, r.value])(read('Konto;Soll;Haben\n5000;6000;\n2260;-;6000\n')), ['text_before_column', 3, 'Soll', '-']);
  assert.deepEqual(((r) => [r.error, r.line, r.value])(read('Konto;Soll;Haben\n5000;CHF 6000;\n2260;;6000\n')), ['invalid_amount', 2, 'CHF 6000']);
  // A total row is no account: told apart, so the page says to delete the row.
  assert.deepEqual(((r) => [r.error, r.line, r.value, r.column])(read('Konto;Soll;Haben\n5000;6000.00;\n2260;;6000.00\nTotal;6000.00;6000.00\n')), ['text_before_column', 4, 'Total', 'account_number']);
  for (const no of ['5000-1', '5000A', '1020/1']) {
    assert.deepEqual(((r) => [r.error, r.value, r.column])(read(`Konto;Soll;Haben\n${no};6000.00;\n2260;;6000.00\n`)), ['text_before_column', no, undefined], 'an account number of the book needs quotes, it is not wrong');
    assert.equal(read(`Konto;Soll;Haben\n"${no}";6000.00;\n2260;;6000.00\n`).length, 2);
  }
  // In quotes, or behind the columns, a text says nothing; nor does the booking text itself move anything read.
  assert.deepEqual(read('Text;Konto;Soll;Haben\n"Lohn; Dez";5000;6000;0\n"Lohn";2260;0;6000\n', map), WAGE);
  assert.deepEqual(read('Konto;Soll;Haben;KST;Text\n5000;6000;0;VK;Lohn\n2260;0;6000;VK;Lohn\n', { ...map, cost_center: 'KST', description: 'Text' }).map((l) => l[3]), ['VK', 'VK']);
});

test('a row that cannot be booked names its line, out of every file', () => {
  const t = setup();
  const at = (csv, map = FRANCS) => { const r = preview(t, csv, { columnMap: map }); return [r.error, r.line, r.sides ?? r.negative ?? r.value]; };
  assert.deepEqual(at('# Mai\nKonto;Soll;Haben\n5000;-150.00;\n2260;;-150.00\n'), ['invalid_amount', 3, true]);
  assert.deepEqual(at('Konto;Soll;Haben\n5000;150.00-;\n2260;;150.00\n'), ['invalid_amount', 2, true]);
  assert.deepEqual(at('Konto;Soll;Haben\n5000;6000.00;\n5700;0.00;0.00\n2260;;6000.00\n'), ['invalid_line', 3, 'none']);
  assert.deepEqual(at('Konto;Soll;Haben\n5000;6000.00;6000.00\n2260;;6000.00\n'), ['invalid_line', 2, 'both']);
  assert.deepEqual(at('Konto;Soll;Haben\n5000;6000.00;\n;;6000.00\n').slice(0, 2), ['missing_account', 3]);
  assert.deepEqual(at('Konto,Soll,Haben\n5000,600000,\n\n2260,,-600000\n', RAPPEN), ['invalid_line', 4, 'negative']);
  assert.deepEqual(at('Konto;Soll;Haben\n5000;6000.00;\n9998;;6000.00\n').slice(0, 2), ['unknown_account', 3]);
  const dated = { ...FRANCS, date: 'Datum' };
  for (const day of ['32.07.2026', '30.02.2026', '2026-02-30', '31.07.26']) assert.deepEqual(at(`Datum;Konto;Soll;Haben\n${day};5000;6000.00;\n31.07.2026;2260;;6000.00\n`, dated), ['invalid_date', 2, day]);
  assert.deepEqual(at('Datum;Konto;Soll;Haben\n31.08.2026;5000;6000.00;\n31.07.2026;2260;;6000.00\n', dated).slice(0, 2), ['date_mismatch', 2]);
});

test('a # row below the header is refused in a file, a remark is not', () => {
  for (const row of ['#NV;5000;1200.00;', '"# alt";5000;1200.00;', ' #2 Bonus;5000;1200.00;']) {
    const r = read(`KST;Konto;Soll;Haben\n10;5000;6000.00;\n10;2260;;6000.00\n${row}\n`);
    assert.deepEqual([r.error, r.row, r.line], ['hash_row', 3, 4], row);
  }
  assert.deepEqual(read('# Export\nKonto;Soll;Haben\n# Mai\n5000;6000.00;\n2260;;6000.00\n'), WAGE);
});

test('the columns: a name twice, and a mapped name the file does not have', () => {
  assert.equal(read('Konto;Soll;Haben;Soll\n5000;6000;;1\n2260;;6000;1\n').error, 'duplicate_column');
  const r = read('Konto;Soll;Haben\n5000;6000;\n2260;;6000\n', { ...FRANCS, cost_center: 'KST' });
  assert.deepEqual([r.error, r.header], ['unknown_column', 'KST']);
  assert.equal(read('Konto;Soll\n5000;6000\n2260;6000\n').error, 'missing_columns');
  assert.equal(read('Konto;Soll;Haben\n').error, 'no_rows');
  assert.equal(read('Konto;Soll;Haben\n;;\n').error, 'no_rows');
  assert.equal(read('Konto;Soll;Haben\n;6000;\n2260;;6000\n').error, 'missing_account');
});

test('another currency refuses the file, CHF does not', () => {
  for (const [head, value] of [['W\u00e4hrung', 'EUR'], ['W\u00e4hrung', 'Euro'], ['Devise', '\u20ac'], ['Info', 'EUR']]) {
    const r = read(`Konto;Soll;Haben;${head}\n5000;6000.00;;${value}\n2260;;6000.00;${value}\n`);
    assert.deepEqual([r.error, r.currency], ['unsupported_currency', value], head);
  }
  // A cost centre may be called SEK, a column named currency may say CHF, and one other code among many cells is no list of currencies.
  assert.deepEqual(read('Konto;Soll;Haben;KST\n5000;6000.00;;SEK\n2260;;6000.00;SEK\n', { ...FRANCS, cost_center: 'KST' }).map((l) => l[3]), ['SEK', 'SEK']);
  assert.deepEqual(read('Konto;Soll;Haben;currency\n5000;6000.00;;CHF\n2260;;6000.00;CHF\n'), WAGE);
  assert.equal(read('Konto;Soll;Haben;currency\n5000;6000.00;;CHF\n2260;;6000.00;USD\n').error, 'unsupported_currency');
  assert.equal(read('Konto;Soll;Haben;W\n5000;6000.00;;CHF\n2260;;6000.00;kr\n', { ...FRANCS, currency: 'W' }).error, 'unsupported_currency');
  assert.equal(read('Konto,Soll,Haben,currency\n5000,600000,,CHF\n2260,,600000,CHF\n', RAPPEN).error, 'unsupported_currency', 'the documented format as before');
  assert.deepEqual(read('Konto;Soll;Haben;Info\n5000;6000.00;;EUR\n2260;;6000.00;Netto\n'), WAGE);
  // A home currency column holds amounts, not another currency.
  assert.equal(read('Konto;Soll Hauswährung;Haben;Betrag Fremdwährung\n5000;6000.00;;0.00\n2260;;6000.00;0.00\n', { ...FRANCS, debit: 'Soll Hauswährung' }).length, 2);
  for (const h of ['Soll EUR', 'Soll \u20ac', 'EUR', 'Soll Euro', 'Soll (Eur)']) assert.equal(read(`Konto;${h};Haben\n5000;6000.00;\n2260;;6000.00\n`, { ...FRANCS, debit: h }).error, 'unsupported_currency', h);
  assert.deepEqual(read('Konto;SOLL CHF;Haben;W\u00e4hrung;KST\n5000;6000.00;;CHF;\n2260;;6000.00;CHF;\n', { ...FRANCS, debit: 'SOLL CHF' }), WAGE);
});

test('the unit: a saved mapping is no answer about a file that does not say it, in either direction', () => {
  const t = setup();
  const saved = savePayrollMapping(t.ctx, { name: 'Lohnprogramm Alt', columnMap: RAPPEN, idempotencyKey: 'm-alt' });
  const whole = 'Konto;Soll;Haben\n5000;6000;\n2260;;6000\n';
  assert.equal(preview(t, whole, { mappingId: saved.mappingId }).error, 'amount_unit_unknown', 'it would book CHF 60.00');
  assert.equal(total(preview(t, whole, { mappingId: saved.mappingId, columnMap: FRANCS })), 600000);
  assert.equal(total(preview(t, whole, { mappingId: saved.mappingId, columnMap: RAPPEN })), 6000, 'the caller said Rappen');
  // The other way round: a mapping saved in francs over whole Rappen would book 100 times too much.
  const francs = savePayrollMapping(t.ctx, { name: 'Lohnprogramm Neu', columnMap: FRANCS, idempotencyKey: 'm-fr' });
  for (const csv of ['Konto;Soll;Haben\n5000;600000;0.00\n2260;0.00;600000\n', '"Konto","Soll","Haben"\n"5000","600000",\n"2260",,"600000"\n']) {
    assert.equal(preview(t, csv, { mappingId: francs.mappingId }).error, 'amount_unit_unknown', csv);
    assert.equal(preview(t, csv, { mappingId: francs.mappingId, columnMap: { description: null } }).error, 'amount_unit_unknown', 'a map without amounts is no answer');
    assert.equal(total(preview(t, csv, { mappingId: francs.mappingId, columnMap: FRANCS })), 60000000, 'the caller said francs');
  }
  for (const a of ['6000.00', '6000.-', "6'000,5"]) assert.equal(preview(t, `Konto;Soll;Haben\n5000;${a};\n2260;;${a}\n`, { mappingId: francs.mappingId }).ok, true, a);
  // The header says it, or the file is the documented comma format, which stays as it was.
  const named = savePayrollMapping(t.ctx, { name: 'Rappenkopf', columnMap: { ...RAPPEN, debit_rappen: 'Soll Rp.' }, idempotencyKey: 'm-rp' });
  assert.equal(total(preview(t, 'Konto;Soll Rp.;Haben\n5000;600000;\n2260;;600000\n', { mappingId: named.mappingId })), 600000);
  assert.equal(total(preview(t, 'Konto,Soll,Haben\n5000,600000,0\n2260,0,600000\n', { mappingId: saved.mappingId })), 600000);
  // Rappen are digits only.
  assert.equal(preview(t, 'Konto;Soll;Haben\n5000;600000;0.00\n2260;0.00;600000\n', { columnMap: RAPPEN }).error, 'invalid_amount');
  const r = preview(t, 'Konto,Soll,Haben\n5000,6000.00,0\n2260,0,6000.00\n', { mappingId: saved.mappingId });
  assert.equal(r.error, 'invalid_amount');
  assert.match(r.hint, /debit/);
  // A file that names its columns itself.
  assert.equal(total(preview(t, 'account_number;debit;credit\n5000;6000;0\n2260;0;6000\n')), 600000);
  assert.equal(total(preview(t, 'account_number,debit_rappen,credit_rappen\n5000,600000,0\n2260,0,600000\n')), 600000);
});

/** A deterministic source of numbers below k. */
const random = (seed) => (k) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return (seed >>> 8) % k;
};

test('a file from any writer is read with its true accounts, sides, amounts and cost centres, or refused', () => {
  const rnd = random(20261223);
  const pick = (a) => a[rnd(a.length)];
  const group = (f, mark) => String(f).replace(/\B(?=(\d{3})+(?!\d))/g, mark);
  const cents = (m) => String(m % 100).padStart(2, '0');
  const WRITE = [
    (m) => `${Math.floor(m / 100)}.${cents(m)}`, (m) => `${Math.floor(m / 100)},${cents(m)}`, (m) => (m % 100 ? `${Math.floor(m / 100)}.${cents(m)}` : String(m / 100)),
    (m) => `${group(Math.floor(m / 100), ',')}.${cents(m)}`, (m) => `${group(Math.floor(m / 100), '.')},${cents(m)}`, (m) => `${group(Math.floor(m / 100), "'")}.${cents(m)}`,
  ];
  const TEXTS = ['Lohn', 'Lohn; Mai', 'Lohn, Mai', 'Umbuchung 5000; 5700', 'Umbuchung 5000, 5700', 'Team 200; 200', 'a; b; 1020', '', 'Lohn;6000.00', 'Rest;'];
  let readable = 0;
  let refused = 0;
  for (let i = 0; i < 150000; i += 1) {
    const sep = pick([';', ';', '\t', ',']);
    const quote = pick(['none', 'none', 'rfc', 'all']);
    // How the program writes its lines: every way of ending one that a critic or this test has met.
    const style = pick(['keep', 'drop', 'block', 'closed', 'closed, dropped', 'closed, header not', 'header longer', 'header closed']);
    const amount = pick(WRITE);
    const zero = pick(['', '', '0', '0.00', '-']);
    const cols = ['Konto', 'Soll', 'Haben', 'KST', ...['Text', 'Gegenkonto', 'Std', 'Soll Vormonat', 'Haben Vormonat', 'Notiz', 'Beleg'].filter(() => rnd(2) === 0)];
    for (let k = cols.length - 1; k > 0; k -= 1) { const j = rnd(k + 1); [cols[k], cols[j]] = [cols[j], cols[k]]; }
    const m = pick([600000, 5000 + rnd(900000), (1 + rnd(900)) * 100]);
    const truth = [[pick(['5000', '5700']), m, 0], [pick(['2260', '1020']), 0, m]].map((l) => [...l, pick(['', '10', '200', 'VK'])]);
    const q = (v) => (quote === 'all' || (quote === 'rfc' && (v.includes(sep) || v.includes('"'))) ? `"${v}"` : v);
    const rows = truth.map(([account, debit, credit, kst]) => {
      const cells = cols.map((c) => q({ Konto: account, Soll: debit ? amount(debit) : zero, Haben: credit ? amount(credit) : zero, KST: kst, Text: pick(TEXTS), Notiz: pick(TEXTS), Gegenkonto: pick(['1020', '5000', '']), Std: pick(['160.5', '160,50', '8', '']), 'Soll Vormonat': pick([amount(m), '0', '']), 'Haben Vormonat': pick([amount(m), '0', '']), Beleg: pick(['B 7', '7', '']) }[c]));
      return cells;
    });
    const filled = (cells) => cells.findLastIndex((c) => c !== '' && c !== '""') + 1;
    if (style.endsWith('dropped') || style === 'drop' || style === 'closed, header not') for (const cells of rows) cells.length = filled(cells);
    if (style === 'block') { const width = Math.max(...rows.map(filled)); for (const cells of rows) cells.length = width; }
    const end = style.startsWith('closed') ? sep : '';
    const head = cols.map(q).join(sep) + ({ closed: sep, 'closed, dropped': sep, 'header longer': `${sep}${q('Bemerkung')}`, 'header closed': sep }[style] ?? '');
    const csv = [head, ...rows.map((cells) => cells.join(sep) + end)].join('\n');
    const r = read(csv, { ...FRANCS, cost_center: 'KST' });
    if (!Array.isArray(r)) { refused += 1; continue; }
    readable += 1;
    assert.deepEqual(r, truth, csv);
  }
  assert.ok(readable > 5000 && refused > 5000, `${readable} read, ${refused} refused`);
});

/** The reader of develop before this change, word for word in what it does: the documented Rappen format must not notice. */
function before(content, map) {
  const split = (line) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i += 1; } else q = false; } else cur += ch; } else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    return [...out, cur];
  };
  const amount = (v) => { const s = (v ?? '').trim(); return s === '' ? 0 : /^-?\d+$/.test(s) ? Number(s) : null; };
  const rows = content.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  if (rows.length < 2) return 'no_rows';
  const header = split(rows[0]).map((h) => h.trim());
  const [a, d, c, k] = [map.account_number, map.debit_rappen, map.credit_rappen, map.cost_center].map((h) => header.indexOf(h));
  if (a < 0 || d < 0 || c < 0) return 'missing_columns';
  const lines = [];
  for (const row of rows.slice(1)) {
    const cells = split(row);
    const [dr, cr, account] = [amount(cells[d]), amount(cells[c]), (cells[a] ?? '').trim()];
    if (dr === null || cr === null) return 'invalid_amount';
    if (account === '') return 'missing_account';
    lines.push([account, dr, cr, k < 0 ? '' : (cells[k] ?? '').trim()]);
  }
  return lines;
}

test('a comma file in Rappen is read as before, whatever stands in it', () => {
  const rnd = random(7);
  const pick = (a) => a[rnd(a.length)];
  const map = { ...RAPPEN, cost_center: 'KST' };
  for (let i = 0; i < 15000; i += 1) {
    const cols = ['Konto', 'Soll', 'Haben', ...['KST', 'Text', 'Soll', 'Notiz', '"#"'].filter(() => rnd(3) === 0)].sort(() => rnd(3) - 1);
    const cell = (c) => pick({ Konto: ['5000', '2260', '5000', '""', '"5700"'], Soll: ['600000', '0', '', '600,000', '"600000"', '-5', '6000.00', ' 7 '], Haben: ['600000', '0', '', '500'], KST: ['10', '', 'a'], Text: ['Lohn', 'Lohn, Mai', '"a, b"', '"a ""b"""', 'x"y', '#1'], Notiz: ['', '1', 'n'], '"#"': ['1', '2'] }[c]);
    const rows = Array.from({ length: rnd(4) }, () => pick(['', '', '', '# ', ' #']) + cols.map(cell).slice(0, cols.length - (rnd(6) === 0 ? 1 : 0)).join(',') + pick(['', '', ',']));
    const csv = [...(rnd(5) === 0 ? [pick(['# Export, Mai', '#,a,b,c,d'])] : []), cols.join(','), ...rows].join(pick(['\n', '\r\n', '\n\n']));
    const r = read(csv, map, true);
    assert.deepEqual(Array.isArray(r) ? r : r.error, before(csv, map), JSON.stringify(csv));
  }
});

test('the page sees the same cells (the same table is read in PayrollColumnMap.test.tsx)', () => {
  for (const c of JSON.parse(readFileSync(new URL('./fixtures/wage-tables.json', import.meta.url), 'utf8'))) assert.deepEqual(wageTable(c.text), c.table, c.name);
});

test('a format saved in francs books francs, once', () => {
  const t = setup();
  const saved = savePayrollMapping(t.ctx, { name: 'Lohnprogramm Neu', columnMap: FRANCS, idempotencyKey: 'm-neu' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const csv = "Konto;Soll;Haben\n5000;6'000.05;\n2260;;6000.05\n";
  const before = entries(t);
  const input = { mappingId: saved.mappingId, confirm: true, idempotencyKey: 'wj-once' };
  const a = preview(t, csv, input);
  assert.equal(a.ok, true, JSON.stringify(a));
  const b = preview(t, csv, input);
  assert.equal(a.amountUnit, 'francs', 'the booking says how the file was read');
  assert.equal(b.postedEntryId, a.postedEntryId);
  // The key answers before the file is read: what stands behind it then no longer matters.
  assert.equal(preview(t, 'Konto,Soll\n5000,6,500.00\n', input).postedEntryId, a.postedEntryId);
  assert.equal(entries(t), before + 1);
  const sum = t.store.db.prepare('SELECT SUM(debit_minor) AS d, SUM(credit_minor) AS c FROM journal_line WHERE entry_id = ?').get(a.postedEntryId);
  assert.deepEqual([sum.d, sum.c], [600005, 600005]);
});

test('francs and Rappen never mix: in one mapping, in one file, or against the header', () => {
  const t = setup();
  const both = savePayrollMapping(t.ctx, { name: 'Beides', columnMap: { account_number: 'Konto', debit: 'Soll', credit_rappen: 'Haben' }, idempotencyKey: 'm-mix' });
  assert.equal(both.error, 'invalid_input');
  assert.equal(preview(t, 'account_number,debit,credit_rappen\n5000,6000,0\n2260,0,600000\n').error, 'amount_unit_mixed');
  const pairs = 'account_number;debit;credit;debit_rappen;credit_rappen\n5000;6000;0;600000;0\n2260;0;6000;0;600000\n';
  for (const over of [{}, { columnMap: { debit: null } }, { columnMap: { debit: 'debit', credit: 'credit' } }]) assert.equal(total(preview(t, pairs, over)), 600000, 'both pairs: Rappen as before, francs when mapped');
  assert.equal(preview(t, pairs, { columnMap: { debit: 'debit', credit_rappen: 'credit_rappen' } }).error, 'amount_unit_mixed');
  // The file says Rappen: reading it as francs would book a hundred times the wage.
  for (const h of ['Soll (Rappen)', 'Soll Rp.', 'SOLL_RAPPEN', 'SollRp', 'Soll Cts.']) {
    const r = preview(t, `Konto;${h};Haben\n5000;600000;0\n2260;0;600000\n`, { columnMap: { ...FRANCS, debit: h } });
    assert.deepEqual([r.error, r.header], ['amount_unit_conflict', h]);
  }
});

test('an explicit column wins over the saved one with its unit', () => {
  assert.deepEqual(mergeColumnMap(RAPPEN, { debit: 'Soll', credit: 'Haben' }), { account_number: 'Konto', debit: 'Soll', credit: 'Haben' });
  assert.deepEqual(mergeColumnMap(FRANCS, { debit_rappen: 'S', credit_rappen: 'H' }), { account_number: 'Konto', debit_rappen: 'S', credit_rappen: 'H' });
  assert.deepEqual(mergeColumnMap(RAPPEN, { description: 'Text' }), { ...RAPPEN, description: 'Text' });
  assert.deepEqual(mergeColumnMap(RAPPEN, { debit_rappen: 'S' }), { ...RAPPEN, debit_rappen: 'S' });
  assert.deepEqual(mergeColumnMap(RAPPEN, null), RAPPEN, 'no map beside a saved format is no map, never a crash');
});

test('an amount key without a header says nothing: a saved format in Rappen keeps its columns and its unit', () => {
  const t = setup();
  const saved = { account_number: 'Konto', debit_rappen: 'debit', credit_rappen: 'credit' };
  const m = savePayrollMapping(t.ctx, { name: 'Programm mit englischen Köpfen', columnMap: saved, idempotencyKey: 'm-null' });
  const csv = 'Konto,debit,credit\n5000,600000,0\n2260,0,600000\n';
  for (const columnMap of [{ debit: null }, { debit: null, credit: null, description: null }, { debit_rappen: null, credit_rappen: null }]) {
    const r = preview(t, csv, { mappingId: m.mappingId, columnMap });
    assert.deepEqual([total(r), r.preview.amountUnit], [600000, 'rappen'], JSON.stringify(columnMap));
  }
});

test('parseFrancs is exact for every Rappen, never a float', () => {
  for (let m = 0; m <= 20000; m += 1) assert.equal(parseFrancs(`${Math.floor(m / 100)}.${String(m % 100).padStart(2, '0')}`), m);
  assert.equal(parseFrancs("90'071'992'547'409.91"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseFrancs("90'071'992'547'409.92"), null);
  assert.equal(parseFrancs('-12.50'), -1250, 'the sign is read; the posting refuses a negative side');
});
