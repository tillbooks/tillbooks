/** The question field's reading (US-A24.89): what is a question, what is a need, and what stays a search. */
import { describe, expect, it } from 'vitest';

import { askLines, inSentence, question, readAsk, type AskSources } from './askModel';

const words = { locale: 'de-CH', who: 'Wer darf', should: 'soll', not: 'nicht', butNot: 'aber nicht', and: 'und' };
const sources: AskSources = {
  words,
  rights: [
    { id: 'pay', label: 'Zahlungen erfassen' },
    { id: 'post', label: 'Buchen' },
    { id: 'issue', label: 'Belege erstellen und ausstellen' },
    { id: 'send', label: 'Belege versenden' },
    { id: 'export', label: 'Abschlüsse exportieren (Journal, Abschluss, MWST)' },
  ],
  actions: [{ id: 'po_send', label: 'Bestellung senden' }],
  people: [
    { memberId: 'm1', name: 'Anna Keller' },
    { memberId: 'm2', name: 'Beat Muster' },
    { memberId: 'm3', name: 'Beat Roth' },
  ],
};
const read = (text: string) => readAsk(text, sources);
const ids = (items: readonly { id: string }[]) => items.map((i) => i.id);

describe('the question field reads a line', () => {
  it('a question names one right or one activity, in any case, with or without its mark', () => {
    for (const text of ['Wer darf Zahlungen erfassen?', 'wer darf zahlungen erfassen', ' Wer  darf Zahlungen erfassen ?']) {
      const r = read(text);
      expect(r.stage === 'who' && r.ask?.kind === 'who' && r.ask.item.id).toBe('pay');
    }
    const action = read('Wer darf Bestellung senden?');
    expect(action.stage === 'who' && action.ask).toMatchObject({ item: { id: 'po_send' }, action: true });
    expect(read('Wer darf Zahl')).toMatchObject({ stage: 'who', rest: 'Zahl', ask: null });
  });

  it('a need takes several rights, whatever commas and «und» their names hold', () => {
    const r = read('Anna Keller soll Belege erstellen und ausstellen, Abschlüsse exportieren (Journal, Abschluss, MWST) und Belege versenden, aber nicht buchen');
    if (r.stage !== 'need' || r.ask?.kind !== 'need') throw new Error(JSON.stringify(r));
    expect(ids(r.ask.may)).toEqual(['issue', 'export', 'send']);
    expect(ids(r.ask.mayNot)).toEqual(['post']);
    const not = read('Anna soll nicht Zahlungen erfassen');
    expect(not.stage === 'need' && not.ask).toMatchObject({ person: { memberId: 'm1' }, may: [], mayNot: [{ id: 'pay' }] });
  });

  it('nothing half said is answered', () => {
    for (const text of ['Anna Keller soll', 'Anna Keller soll Belege', 'Anna Keller soll Belege versenden,', 'Anna Keller soll Belege versenden, aber nicht', 'Anna Keller soll Belege versenden, aber nicht flie', 'Anna Keller soll Belege versendenx']) {
      const r = read(text);
      expect(r.stage === 'need' && r.ask, text).toBeNull();
    }
  });

  it('a name two people share is not guessed, and any other line stays a search', () => {
    expect(read('Beat soll buchen').stage).toBe('open');
    expect(read('Niemand soll buchen').stage).toBe('open');
    expect(read('muster.example')).toEqual({ stage: 'open', rest: 'muster.example' });
  });

  it('every line it offers is a line it can read', () => {
    const answered = (text: string) => {
      const r = read(text);
      return r.stage !== 'open' && r.ask !== null;
    };
    for (const text of ['', 'beleg', 'Wer darf ', 'Wer darf best', 'Anna Keller soll ', 'Anna Keller soll Belege versenden, aber nicht ', 'Anna Keller soll bel']) {
      const lines = askLines(read(text), sources);
      expect(lines.length, text).toBeGreaterThan(0);
      for (const line of lines) if (line.item !== undefined) expect(answered(line.text), line.text).toBe(true);
    }
    expect(askLines(read('Anna Keller soll Belege versenden'), sources).map((l) => l.text)).toEqual(['Anna Keller soll Belege versenden, aber nicht ']);
    expect(askLines(read('xyz'), sources)).toEqual([]);
  });

  it('a right stands in a sentence as the language writes it', () => {
    expect(question({ id: 'post', label: 'Buchen' }, words)).toBe('Wer darf buchen?');
    expect(inSentence('Zahlungen erfassen', 'de-CH')).toBe('Zahlungen erfassen');
    expect(inSentence('Post entries', 'en')).toBe('post entries');
    expect(inSentence('AHV number', 'en')).toBe('AHV number');
  });
});
