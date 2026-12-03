/**
 * The Kassenbuch CSV export goes through the Studio's one CSV cell writer (`lib/csv.ts`, CWE-1236): a text that a
 * spreadsheet would read as a formula gets a leading apostrophe, while a plain franc amount stays a number.
 */
import { describe, expect, it } from 'vitest';

import { bookCsv, type CashBookDto } from './model';

function book(text: string, party: string, balanceMinor: number): CashBookDto {
  return {
    register: { id: 'reg_1', name: 'Kasse Laden Thun', currency: 'CHF' },
    from: '2026-11-01',
    to: '2026-11-30',
    openingMinor: 30000,
    closingMinor: balanceMinor,
    columns: [],
    negativeDays: 0,
    rows: [{ date: '2026-11-20', belegNumber: '2026-1120-001', text, reasonName: 'Material', party, inMinor: 0, outMinor: 31840, balanceMinor } as unknown as CashBookDto['rows'][number]],
  };
}

describe('bookCsv', () => {
  it('neutralises a formula lead in a text field', () => {
    const csv = bookCsv(book('=HYPERLINK("http://example.invalid")', '@Holzwerkstattbedarf', -1840), ['Datum', 'Beleg', 'Text', 'Grund', 'Partei', 'Einnahme', 'Ausgabe', 'Saldo']);
    const line = csv.split('\r\n')[1] ?? '';
    expect(line).toContain(`"'=HYPERLINK(""http://example.invalid"")"`);
    expect(line).toContain(`"'@Holzwerkstattbedarf"`);
  });

  it('keeps a negative franc amount a plain number', () => {
    const csv = bookCsv(book('Schleifpapier', 'Holzwerkstattbedarf Oberland AG', -1840), ['Datum']);
    const line = csv.split('\r\n')[1] ?? '';
    expect(line.endsWith(';-18.40')).toBe(true);
    expect(line).toContain(';318.40;');
  });
});
