/**
 * A26 US-A26.6, the sentences of `ledger_qa` as a pure function (`questionSentences.ts`): what each phrase means, for
 * five starts of the business year, and that a question with one word more, less or elsewhere is refused, or is itself
 * one of the sentences with its own days. The verb is in `reads.test.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DAYS, PERIODS, SENTENCES, readQuestion } from '../../dist/core/agent/questionSentences.js';

const TODAY = '2026-12-24';
const read = (question, start = '01-01', today = TODAY) => {
  const r = readQuestion(question, today, start);
  if (r === undefined) return 'refused';
  if (r.figure === 'open_items') return `open ${r.asOf ?? 'today'}`;
  return r.window === undefined ? 'all' : `${r.window.from}..${r.window.to}`;
};
const each = (rows, start, today) => {
  for (const [days, questions] of Object.entries(rows)) for (const question of questions) assert.equal(read(question, start, today), days, `${question} (${start ?? '01-01'})`);
};

test('the lists hold what they held when they were last read', () => {
  assert.deepEqual([SENTENCES.length, PERIODS.size, DAYS.size], [23, 3504, 344]);
});

test('turnover: the period of each phrase, in a calendar book', () => {
  each({
    all: ['Umsatz', 'Umsatz?', 'Gesamtumsatz', 'Umsatz aller Jahre', 'Wie hoch ist unser Umsatz insgesamt?', 'revenue of all years', 'revenue in total', 'What is our turnover?'],
    '2025-01-01..2025-12-31': [
      'Umsatz 2025', 'Umsatz 2025.', '2025 Umsatz', 'umsatz  2025 ?', 'Umsatz für das Jahr 2025', 'Umsatz im Jahr 2025', 'Umsatz im ganzen Jahr 2025', 'Umsatz des Jahres 2025', 'Umsatz im Geschäftsjahr 2025', 'Umsatz Kalenderjahr 2025', 'Jahresumsatz 2025',
      'Umsatz letztes Jahr', 'Umsatz im Vorjahr', 'Umsatz letztes Geschäftsjahr', 'Wie hoch war der Umsatz im letzten Jahr?', 'Was war der Umsatz 2025?', 'Wie viel Umsatz haben wir im letzten Jahr gemacht?', 'Wieviel Umsatz hatten wir 2025?', 'Zeig mir den Umsatz 2025',
      'revenue in 2025', 'What was our turnover last year?', "What's last year's revenue?", 'What’s our revenue for 2025?', 'How much revenue did we make last year?', "last year's turnover", 'show me the total revenue 2025',
    ],
    '2024-01-01..2024-12-31': ['Umsatz vorletztes Jahr', 'revenue the year before last'],
    '2026-01-01..2026-12-31': ['Umsatz dieses Jahr', 'Umsatz im laufenden Jahr', 'revenue this year'],
    '2025-01-01..2025-06-30': ['Umsatz erstes Halbjahr 2025', 'Umsatz H1 letztes Jahr', 'Umsatz 1. Semester 2025', 'revenue first half of 2025'],
    '2026-07-01..2026-12-31': ['Umsatz zweites Halbjahr', 'H2 Umsatz'],
    '2025-01-01..2025-03-31': ['Umsatz Q1 2025', 'Umsatz Q1/2025', 'Q1 2025 Umsatz', 'Umsatz im ersten Quartal des Vorjahres', 'Umsatz 1. Quartal 2025', 'revenue first quarter of 2025', 'Quartalsumsatz Q1 2025', 'Umsatz vom 01.01.2025 bis 31.03.2025', 'revenue from 2025-01-01 to 2025-03-31'],
    '2026-07-01..2026-09-30': ['Umsatz letztes Quartal', 'Umsatz Q3', 'revenue last quarter'],
    '2026-10-01..2026-12-31': ['Umsatz Q4', 'Umsatz in diesem Quartal'],
    '2025-12-01..2025-12-31': ['Umsatz Dez 2025', 'Umsatz Dez. 2025', 'Umsatz im Dezember 2025', 'Umsatz 12.2025', 'Umsatz 2025-12', 'Umsatz im Dezember des letzten Jahres', 'Monatsumsatz Dezember 2025', 'revenue Dec 2025', 'Dezember 2025 Umsatz'],
    '2026-05-01..2026-05-31': ['Umsatz im Mai', 'revenue in May', 'revenue for May 2026'],
    '2026-03-01..2026-03-31': ['Umsatz M\u0061\u0308rz', 'Umsatz Maerz 2026', 'revenue March'],
    '2026-11-01..2026-11-30': ['Umsatz letzten Monat', 'Umsatz im Vormonat', 'revenue last month'],
    '2026-12-24..2026-12-24': ['Umsatz heute', 'revenue today'],
    '2026-12-23..2026-12-23': ['Umsatz gestern', 'revenue yesterday'],
    '2025-12-31..2025-12-31': ['Umsatz am 31.12.2025', 'revenue on 2025-12-31'],
  });
});

test('turnover: a business year that is not the calendar year', () => {
  each({
    '2025-07-01..2026-06-30': ['Umsatz 2025', 'Umsatz 2025/26', 'Umsatz 2025/2026', 'Umsatz Geschäftsjahr 2025/26', 'Umsatz letztes Jahr', 'revenue in fiscal year 2025'],
    '2025-01-01..2025-12-31': ['Umsatz im Kalenderjahr 2025', 'revenue calendar year 2025'],
    '2025-07-01..2025-09-30': ['Umsatz Q1 2025', 'Umsatz Q1 2025/26', 'Umsatz Q1 letztes Jahr'],
    '2026-04-01..2026-06-30': ['Umsatz Q4', 'Umsatz viertes Quartal 2025/2026'],
    '2026-01-01..2026-06-30': ['Umsatz H2 2025'],
    '2025-05-01..2025-05-31': ['Umsatz Mai 2025', 'revenue May of 2025'],
    // The calendar's year or the business year's: nobody can say.
    refused: ['Umsatz Mai im Jahr 2025', 'Umsatz Mai des Jahres 2025', 'Umsatz Mai letztes Jahr', 'Umsatz im Mai des Geschäftsjahres 2025', 'Umsatz Mai 2025/26', 'Umsatz 2025/27', 'Umsatz 2025/2027', 'Umsatz 2025/25'],
  }, '07-01');
  assert.equal(readQuestion('Umsatz 2025', TODAY, '07-01').year, 'Geschäftsjahr 2025/26');
  assert.equal(readQuestion('Umsatz 2099', TODAY, '07-01').year, 'Geschäftsjahr 2099/00');
  assert.equal(readQuestion('Umsatz Kalenderjahr 2025', TODAY, '07-01').year, undefined);
  assert.equal(readQuestion('Umsatz 2025', TODAY, '01-01').year, undefined);
  // The first and the last day of a business year.
  assert.equal(read('Umsatz dieses Jahr', '07-01', '2026-06-30'), '2025-07-01..2026-06-30');
  assert.equal(read('Umsatz dieses Jahr', '07-01', '2026-07-01'), '2026-07-01..2027-06-30');
  // Parts of a year that starts within a month are not told.
  for (const start of ['03-15', '01-31', '02-29']) for (const q of ['Umsatz Q1 2025', 'Umsatz H1', 'Umsatz letztes Quartal']) assert.equal(read(q, start), 'refused', `${q} ${start}`);
  assert.equal(read('Umsatz 2025', '03-15'), '2025-03-15..2026-03-14');
  assert.equal(read('Umsatz 2025', '01-31'), '2025-01-31..2026-01-30');
  assert.deepEqual([read('Umsatz 2023', '02-29'), read('Umsatz 2024', '02-29'), read('Umsatz 2025', '02-29')], ['2023-03-01..2024-02-28', '2024-02-29..2025-02-28', '2025-03-01..2026-02-28']);
  assert.equal(read('Umsatz dieses Jahr', '02-29', '2025-02-28'), '2024-02-29..2025-02-28');
  // The first day of a month, a quarter or a half has begun it.
  assert.deepEqual(['Umsatz im Juli', 'Umsatz Q3', 'Umsatz H2', 'Umsatz in diesem Quartal'].map((q) => read(q, '01-01', '2026-07-01')), ['2026-07-01..2026-07-31', '2026-07-01..2026-09-30', '2026-07-01..2026-12-31', '2026-07-01..2026-09-30']);
});

test('open debtors stand on a day, never on a period', () => {
  each({
    'open today': ['Offene Debitoren', 'offene Posten?', 'Debitoren', 'Wie hoch sind die offenen Rechnungen?', 'Wie viele offene Rechnungen haben wir?', 'How many open invoices do we have?', 'receivables', 'what are our open items'],
    [`open ${TODAY}`]: ['Offene Debitoren heute', 'Offene Debitoren per heute', 'Offene Posten insgesamt', 'open items as of today'],
    'open 2026-12-23': ['Offene Debitoren gestern', 'Wie hoch waren die offenen Debitoren gestern?', 'How many open invoices do we have as of yesterday?'],
    'open 2025-12-31': ['Offene Debitoren per 31.12.2025', 'Offene Debitoren am 2025-12-31', 'Offene Debitoren per Ende 2025', 'Offene Debitoren Ende letztes Jahr', 'Offene Debitoren per Ende Q4 2025', 'Offene Posten per Ende Dezember 2025', 'open items at the end of last year', 'receivables as of 31.12.2025'],
    'open 2026-11-30': ['Offene Debitoren per Ende November', 'Offene Debitoren Ende letzten Monat'],
    refused: [
      'Offene Debitoren 2025', 'Offene Debitoren letztes Jahr', 'Offene Debitoren im Juni', 'Offene Posten dieses Jahr', 'Offene Debitoren per 25.12.2026', 'Offene Debitoren per Ende 2026', 'Offene Debitoren per Ende Dezember',
      'Wie viele Debitoren haben wir?', 'Wie hoch waren die offenen Debitoren?', 'Wie hoch waren die offenen Debitoren heute?', 'Wie viel offene Debitoren haben wir gestern gemacht?', 'gestern offene Debitoren', "last year's receivables", 'Offene Rechnungen über 90 Tage', 'Offene Posten von Müller',
    ],
  });
  // In a shifted book the end of 2025 is 31 December or 30 June: only the business year said in words is told.
  each({
    refused: ['Offene Debitoren per Ende 2025', 'Offene Debitoren Ende letztes Jahr', 'open items at the end of 2025', 'open items at the end of last year'],
    'open 2026-06-30': ['Offene Debitoren per Ende 2025/26', 'Offene Debitoren per Ende Geschäftsjahr 2025', 'Offene Debitoren Ende letztes Geschäftsjahr', 'open items at the end of fiscal year 2025'],
    'open 2025-12-31': ['Offene Debitoren per 31.12.2025', 'Offene Debitoren per Ende Dezember 2025'],
  }, '07-01');
});

test('what is none of the sentences is refused, however near it comes', () => {
  each({
    refused: [
      'Umsatz 2025 und 2026', 'Umsatz 2026-13', 'Umsatz 13.2025', 'Umsatz am 31.02.2025', 'Umsatz von Januar bis März', 'Umsatz am 5. Januar', 'Umsatz Q1 und Q2', 'Umsatz seit 2026', 'Umsatz bis März', 'Umsatz nach 2024', 'revenue through 2025', 'Umsatz 1.1. bis 31.3.',
      'Umsatz 01.03.26', 'Umsatz 12/2025', 'Umsatz YTD', 'Umsatz 2025 bisher', 'Umsatz Anfang 2025', 'Umsatz Ende 2025', 'Umsatz letzte 3 Monate', 'Umsatz vor zwei Jahren', 'Umsatz nächstes Jahr', 'Umsatz ohne Juni 2026', 'Umsatz 2025 ohne Q4', 'Umsatz 2025 minus 2024',
      'Umsatz 2025-2026', 'Umsatz pro Jahr', 'Jahresumsatz', 'Jahresumsatz insgesamt', 'Monatsumsatz 2025', 'Quartalsumsatz Mai 2025', 'Umsatz mit Müller AG 2025', 'Umsatz und offene Posten 2025', 'Umsatz 2025/26', 'Umsatz vom 31.03.2025 bis 01.01.2025', 'im Jahr 2025 Umsatz',
      'May I have the revenue', 'Netto-Umsatz 2025', 'Umsatz 2025 in EUR', 'Umsatz 1850', 'Umsatz 12025', 'Umsatz 2025!?', 'Umsatzsteuer 2025', 'Ertrag 2025', '', 'Was ist Umsatz?', 'What is revenue?', 'Wie viel Debitoren haben wir?',
    ],
  });
});

// Every sentence with a word more, a word less, one doubled or two swapped is refused, or is itself a sentence. Those
// that are stand in the counts below; a new one has to be looked at before the number is changed.
test('a word more, less or elsewhere never leaves the answer standing as if it had not been there', () => {
  const EXTRA = ['ohne', 'bis', 'seit', 'us', 'in wir', 'netto', '7', 'müller', 'nicht', 'und', 'vor'];
  const fill = (s, figure, period) => s.text.replace(/\[([^\]]+)\] /g, (_, a) => `${a.split('|')[0]} `).replace(/\(([^)]+)\) /g, (_, a) => `${a.split('|')[0]} `).replace('FIGURE', figure).replace('PERIOD', period);
  const standing = { added: new Set(), taken: new Set(), doubled: new Set(), swapped: new Set() };
  let asked = 0;
  for (const s of SENTENCES) for (const figure of ['umsatz', 'revenue', 'offene debitoren', 'offenen rechnungen', 'open invoices']) for (const period of ['', '2025', 'letztes jahr', 'q4 2025', 'im juni 2025', 'last month', 'gestern', 'per ende 2025', 'as of yesterday']) {
    const question = fill(s, figure, period).replace(/\s+/g, ' ').trim();
    if (read(question) === 'refused') continue;
    asked += 1;
    const words = question.split(' ');
    const look = (kind, ws) => {
      const other = ws.join(' ');
      if (other !== question && read(other) !== 'refused') standing[kind].add(`${other} = ${read(other)}`);
    };
    for (let at = 0; at <= words.length; at += 1) for (const word of EXTRA) look('added', [...words.slice(0, at), word, ...words.slice(at)]);
    for (let at = 0; at < words.length; at += 1) {
      look('taken', words.filter((_, i) => i !== at));
      look('doubled', [...words.slice(0, at), words[at], ...words.slice(at)]);
      if (at > 0) look('swapped', [...words.slice(0, at - 1), words[at], words[at - 1], ...words.slice(at + 1)]);
    }
  }
  assert.deepEqual([asked, ...Object.values(standing).map((set) => set.size)], [487, 0, 511, 0, 4]);
});
