/** How the room of a row is shared: the rules without a browser. SYNTHETIC BY CONSTRUCTION. */
import { describe, expect, it } from 'vitest';

import { kindOf, readFacts, type ColumnFacts } from './columnKind';

const facts = (texts: string[], over: Partial<ColumnFacts> = {}): ColumnFacts => ({ key: 'x', texts, blank: texts.filter((x) => x === '' || x === '–').length, cells: texts.length, numeric: false, status: false, control: false, ...over });

describe('what a column holds, read from its cells', () => {
  it('tells dates, amounts, figures, codes, currencies, kinds and texts apart', () => {
    expect(kindOf(facts(['01.03.2026', '14.12.2026', '–']))).toBe('date');
    expect(kindOf(facts(["CHF 1'234'567.80", '12.00'], { numeric: true }))).toBe('amount');
    expect(kindOf(facts(['4', '12'], { numeric: true }))).toBe('number');
    expect(kindOf(facts(['RE-2026-0012', 'RE-2026-0013']))).toBe('code');
    expect(kindOf(facts(['R-2026-0012', 'R-2026-0013', 'R-2026-0014', 'Ersatzteile Nachtrag 2026-12-22']))).toBe('text');
    expect(kindOf(facts(['CHF', 'EUR']))).toBe('currency');
    expect(kindOf(facts(['Offen', 'Bezahlt'], { status: true }))).toBe('status');
    expect(kindOf(facts(['Rechnung', 'Offerte', 'Rechnung', 'Rechnung', 'Offerte', 'Rechnung', 'Rechnung', 'Rechnung']))).toBe('category');
    // The same few suppliers in every row are still names: they wrap (critic, 23.12.2026).
    expect(kindOf(facts(['Beispiel Rösterei AG', 'Muster Metall AG', 'Beispiel Rösterei AG', 'Beispiel Rösterei AG', 'Muster Metall AG', 'Beispiel Rösterei AG', 'Beispiel Rösterei AG', 'Beispiel Rösterei AG']))).toBe('text');
    expect(kindOf(facts(['Müller AG', 'Boulangerie du Léman Sàrl', 'Kita Sunneschiin']))).toBe('text');
  });
  it('calls a column of dashes empty, never one with a control', () => {
    expect(kindOf(facts(['–', '', '–']))).toBe('empty');
    expect(kindOf(facts(['', ''], { control: true }))).toBe('control');
  });
});

describe('a column whose head is not shown', () => {
  const read = (cell: string) => {
    document.body.innerHTML = `<table><thead><tr><th data-col-key="a"></th></tr></thead><tbody><tr class="data-table-row"><td>${cell}</td></tr></tbody></table>`;
    return kindOf(readFacts(document.querySelector('table') as HTMLTableElement, [{ key: 'a', numeric: false, headless: true }])[0] as ReturnType<typeof readFacts>[number]);
  };
  it('names the row when its cells say something, and is an act or a mark when they do not', () => {
    expect(read('<span>GR-2026-0005</span> <span>BE-2026-0002 · Rösterei Seeblick AG</span>')).toBe('text');
    expect(read('<button class="icon-button"><span>Löschen</span></button>')).toBe('control');
    expect(read('<svg></svg>')).toBe('control');
  });
});

describe('blank in every loaded row', () => {
  const read = (values: string[], numeric = true) => {
    document.body.innerHTML = `<table><thead><tr><th data-col-key="a"></th></tr></thead><tbody>${values.map((v) => `<tr class="data-table-row"><td>${v}</td></tr>`).join('')}</tbody></table>`;
    return kindOf(readFacts(document.querySelector('table') as HTMLTableElement, [{ key: 'a', numeric }])[0] as ReturnType<typeof readFacts>[number]);
  };
  it('a state with a sentence beside it is a text and wraps, one with a short word stays a state', () => {
    expect(read(['<span class="status-word">Erledigt</span>', '<span class="status-word">Fehler</span> <span>heute</span>'], false)).toBe('status');
    expect(read(['<span class="status-word">Erledigt</span>', '<span class="status-word">Fehler</span> <span>Der Vorgang wurde nicht gefunden, versuch es später noch einmal.</span>'], false)).toBe('text');
  });
  it('means every row, also after the first ones that are read', () => {
    const none = Array.from({ length: 90 }, () => '');
    expect(read(none)).toBe('empty');
    expect(read([...none, '12.50'])).not.toBe('empty');
    expect(read([...none, '<input>'])).not.toBe('empty');
  });
});
