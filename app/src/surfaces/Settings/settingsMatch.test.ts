/**
 * D260 fix round, defect 1: the settings search matches a row's label, group, topic and option words, never its
 * description or key, and allows one typo only per whole word of five letters or more. Synthetic catalog.
 */
import { describe, expect, it } from 'vitest';

import type { SettingsIndexEntry } from '../../lib/settings-index';
import { matchSettings, pageReason, wordMatches } from './settingsMatch';

function entry(id: string, label: string, over: Partial<SettingsIndexEntry> = {}): SettingsIndexEntry {
  return {
    kind: 'setting',
    id,
    area: 'buchhaltung',
    areaLabel: 'Buchhaltung',
    subgroup: 'Allgemein',
    label,
    current: '',
    valueLabels: [],
    keywords: [],
    areaKeywords: [],
    otherLabel: '',
    descriptions: [],
    keyWords: id.split(/[._]/),
    route: `/settings/x?focus=${id}`,
    ...over,
  };
}

const PLACE: Record<string, string> = { 'docs.archive': 'Belege und Dokumente' };

const INDEX: SettingsIndexEntry[] = [
  // Label holds Beleg (6).
  entry('a.receipt_required', 'Beleg Pflicht'),
  entry('a.receipt_numbering', 'Belegnummern fortlaufend'),
  entry('a.receipt_upload', 'Belege hochladen'),
  entry('a.receipt_ocr', 'Rechnungsbeleg lesen'),
  entry('a.receipt_reminder', 'Fehlender Beleg erinnern'),
  entry('a.receipt_format', 'Belegformat'),
  // Group holds Beleg (2).
  entry('b.scan_quality', 'Scanqualität', { subgroup: 'Belege' }),
  entry('b.scan_color', 'Farbe beim Scannen', { subgroup: 'Belege' }),
  // Topic holds Beleg (2).
  entry('docs.archive', 'Aufbewahrung in Jahren'),
  entry('docs.archive_place', 'Ablageort', { id: 'docs.archive' }),
  // Beleg only in the description, the key or a neighbouring word: never a hit.
  entry('c.movement', 'Bewegung anzeigen', { descriptions: ['Zeigt jede Bewegung mit ihrem Beleg.'] }),
  entry('c.columns', 'Spalten', { descriptions: ['Welche Spalten (Beleg, Datum, Betrag) die Liste zeigt.'] }),
  entry('c.creditors', 'Kreditoren', { keyWords: ['beleg', 'kreditoren'] }),
  entry('c.receipt_key', 'Datum', { keywords: ['Beleg'], otherLabel: 'Receipt date' }),
];

const placeWords = (e: SettingsIndexEntry): string[] => [PLACE[e.id] ?? 'Buchhaltung und MWST'];

describe('matchSettings (D260 fix round, defect 1)', () => {
  it('finds a page by what a person does there, a setting only by its own words', () => {
    const list = [
      ...INDEX,
      entry('operations', 'Betrieb', { kind: 'page', subgroup: '', keywords: ['Sicherung', 'Backup', 'backup'], route: '/operations' }),
      entry('x.backup', 'Anlass', { keywords: ['Sicherung', 'Backup'] }),
    ];
    for (const word of ['Sicherung', 'sicher', 'backup']) {
      expect(matchSettings(list, word, { typos: true, placeWords }).map((e) => e.id), word).toEqual(['operations']);
    }
  });

  it('says which word found a page whose name does not say it', () => {
    const page = entry('operations', 'Betrieb', { kind: 'page', keywords: ['Sync', 'Sicherung', 'backup'], route: '/operations' });
    expect(pageReason(page, 'sicher', { typos: true })).toBe('Sicherung');
    expect(pageReason(page, 'Backup', { typos: true })).toBe('backup');
    expect(pageReason(page, 'betrieb', { typos: true })).toBeNull();
    // An earlier keyword one typo away never names itself over a later exact one.
    expect(pageReason(entry('firm', 'Firma', { kind: 'page', keywords: ['Mandat', 'Mandant'], route: '/firm' }), 'mandant', { typos: true })).toBe('Mandant');
    expect(pageReason(entry('x', 'Anlass', { keywords: ['Sicherung'] }), 'sicherung', { typos: true })).toBeNull();
  });

  it('"beleg" finds only rows whose label, group or topic holds Beleg', () => {
    const ids = matchSettings(INDEX, 'beleg', { typos: true, placeWords }).map((e) => e.label);
    expect(ids).toHaveLength(10);
    expect(ids).not.toContain('Bewegung anzeigen');
    expect(ids).not.toContain('Spalten');
    expect(ids).not.toContain('Kreditoren');
    expect(ids).not.toContain('Datum');
    // Matched by their own label first.
    expect(ids.slice(0, 6)).toEqual([
      'Beleg Pflicht',
      'Belegnummern fortlaufend',
      'Belege hochladen',
      'Rechnungsbeleg lesen',
      'Fehlender Beleg erinnern',
      'Belegformat',
    ]);
  });

  it('"bewegung" does not match "beleg", and one typo only reaches a whole word of five letters or more', () => {
    expect(wordMatches('bewegung', 'beleg', true)).toBe(false);
    expect(wordMatches('beleg', 'bewegung', true)).toBe(false);
    const hits = matchSettings(INDEX, 'bewegung', { typos: true, placeWords }).map((e) => e.label);
    expect(hits).toEqual(['Bewegung anzeigen']);
    // One edit on a five-letter word: "belg" is too short, "belegx" reaches "belege".
    expect(wordMatches('belg', 'beleg', true)).toBe(false);
    expect(wordMatches('belegx', 'belege', true)).toBe(true);
    expect(wordMatches('belegx', 'belege', false)).toBe(false);
  });

  it('every searched word must be found, and option words count', () => {
    const withOptions = [...INDEX, entry('d.layout', 'Darstellung', { valueLabels: ['Kompakt', 'Luftig'] })];
    expect(matchSettings(withOptions, 'kompakt', { typos: false }).map((e) => e.label)).toEqual(['Darstellung']);
    expect(matchSettings(withOptions, 'beleg pflicht', { typos: false, placeWords }).map((e) => e.label)).toEqual(['Beleg Pflicht']);
  });

  it('the synonym table adds the words that mean the same', () => {
    const synonyms = new Map([['quittung', [['beleg']]]]);
    expect(matchSettings(INDEX, 'quittung', { typos: false, synonyms }).map((e) => e.label)).toContain('Beleg Pflicht');
  });
});
