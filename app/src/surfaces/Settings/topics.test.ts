/**
 * D260 point 3: every person preference and every workspace setting lands in exactly one topic, and the topics are a
 * presentation only (the workspace areas and the agent's permission per area are unchanged). D260 point 4: the
 * search synonyms find a setting by the word a person types. Reads the engine's own registries (definitions, never a
 * book); the search cases use a SYNTHETIC catalog.
 */
import { describe, expect, it } from 'vitest';

import { SETTINGS } from '../../../../src/core/settings/registry.js';
import { SETTINGS_AREAS, SETTINGS_AREA_DEFS } from '../../../../src/core/settings/areas.js';
import { presentationOf } from '../../../../src/core/settings/presentation.js';
import { PREF_DEFS } from '../../../../src/core/customization/prefDefs/index.js';
import { buildSettingsIndex, searchSettings, type SettingsCatalog } from '../../lib/settings-index';
import { SYNONYMS, TOPICS, TOPIC_TABLE, isPagePrefArea, selectionOf, selectionPath, topicOf } from './topics';

describe('D260: the topics of the Einstellungen', () => {
  it('names the ten topics of the pick, in its order', () => {
    expect(TOPICS.map((t) => t.label['de-CH'])).toEqual([
      'Allgemein',
      'Menü und Bereiche',
      'Seiten',
      'Firma',
      'Buchhaltung und MWST',
      'Bank und Zahlungen',
      'Verkauf und Einkauf',
      'Belege und Formulare',
      'Agent und Automatik',
      'Zugriff und Daten',
    ]);
  });

  it('places every preference area and every workspace area exactly once, and nothing else', () => {
    const key = (m: { kind: string; id: string }) => `${m.kind}:${m.id}`;
    const placed = TOPIC_TABLE.map(key);
    expect(placed.filter((k, i) => placed.indexOf(k) !== i)).toEqual([]);
    const prefAreas = [...new Set(PREF_DEFS.map((d) => d.area.id))].map((id) => `pref:${id}`);
    const areas = SETTINGS_AREAS.map((id) => `area:${id}`);
    expect([...placed].sort()).toEqual([...prefAreas, ...areas].sort());
  });

  it('every preference and every workspace setting lands in exactly one topic', () => {
    const ids = new Set(TOPICS.map((t) => t.id));
    for (const d of PREF_DEFS) {
      const hits = TOPIC_TABLE.filter((m) => m.kind === 'pref' && m.id === d.area.id);
      expect(hits, d.key).toHaveLength(1);
      expect(ids.has(topicOf('pref', d.area.id)), d.key).toBe(true);
    }
    for (const def of SETTINGS) {
      const section = presentationOf(def.key, def.label).area;
      const hits = TOPIC_TABLE.filter((m) => m.kind === 'area' && m.id === section);
      expect(hits, def.key).toHaveLength(1);
    }
  });

  it('every topic holds something, and the eleven workspace areas keep their ids (the agent permission is per area)', () => {
    for (const t of TOPICS) expect(TOPIC_TABLE.some((m) => m.topic === t.id), t.id).toBe(true);
    expect(SETTINGS_AREA_DEFS.map((a) => a.id)).toEqual([...SETTINGS_AREAS]);
    expect(SETTINGS_AREAS).toHaveLength(11);
  });

  it('the person areas of a page sit under Seiten, the others in their topic', () => {
    expect(isPagePrefArea('bank')).toBe(true);
    expect(isPagePrefArea('overview')).toBe(true);
    expect(isPagePrefArea('appearance')).toBe(false);
    expect(topicOf('pref', 'nav')).toBe('menue');
    expect(topicOf('area', 'bereiche')).toBe('menue');
    expect(topicOf('area', 'mwst')).toBe('buchhaltung');
    expect(topicOf('area', 'daten')).toBe('zugriff');
    expect(topicOf('pref', 'forms')).toBe('belege');
  });
});

describe('D260: the routes of the topics', () => {
  const AREAS = [...SETTINGS_AREAS];
  it('a topic and a page under Seiten have their own path, and resolve back', () => {
    expect(selectionPath({ topic: 'bank', page: null })).toBe('/settings/bank');
    expect(selectionPath({ topic: 'seiten', page: 'bank' })).toBe('/settings/seiten/bank');
    expect(selectionOf('/settings/bank', '', AREAS)).toEqual({ topic: 'bank', page: null });
    expect(selectionOf('/settings/seiten/bank', '', AREAS)).toEqual({ topic: 'seiten', page: 'bank' });
    expect(selectionOf('/settings', '', AREAS)).toBeNull();
  });

  it('the older routes still open: a workspace area opens its topic, Meine Einstellungen the topic of its page', () => {
    expect(selectionOf('/settings/mwst', '', AREAS)).toEqual({ topic: 'buchhaltung', page: null });
    expect(selectionOf('/settings/daten', '', AREAS)).toEqual({ topic: 'zugriff', page: null });
    expect(selectionOf('/my-settings', '?area=nav', AREAS)).toEqual({ topic: 'menue', page: null });
    expect(selectionOf('/my-settings', '?area=bank', AREAS)).toEqual({ topic: 'seiten', page: 'bank' });
    expect(selectionOf('/my-settings', '', AREAS)).toEqual({ topic: 'allgemein', page: null });
  });

  it('an unknown topic or page is not found', () => {
    expect(selectionOf('/settings/nirgends', '', AREAS)).toBe('not_found');
    expect(selectionOf('/settings/seiten/appearance', '', AREAS)).toBe('not_found');
  });
});

describe('D260 point 4: the search synonyms', () => {
  const T = (en: string, de: string) => ({ en, 'de-CH': de });
  const NO_KW = { en: [], 'de-CH': [] };
  const setting = (key: string, section: string, de: string) => ({
    key,
    value: 30,
    default: 30,
    overridden: false,
    schema: { type: 'integer' as const, min: 0, max: 120 },
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    label: T(de, de),
    description: T('', ''),
    humanOnly: false,
    askFirst: false,
    answered: true,
    updatedAt: null,
    updatedBy: null,
    section,
    presentation: { subgroup: T('Rechnungen', 'Rechnungen'), label: T(de, de), keywords: NO_KW },
  });
  const catalog: SettingsCatalog = {
    settings: [setting('documents.terms_days', 'verkauf', 'Zahlungsbedingungen'), setting('bank.iban_check', 'bank', 'IBAN prüfen'), setting('vat.rate_mode', 'mwst', 'Mehrwertsteuer runden')],
    unanswered: [],
    areas: [
      { id: 'verkauf', label: T('Sales', 'Verkauf'), icon: 'documents', keywords: NO_KW, pages: [{ id: 'document-templates', route: '/document-templates', label: T('Templates', 'Vorlagen'), keywords: NO_KW }], agentMayChange: false },
      { id: 'bank', label: T('Bank', 'Bank'), icon: 'bank', keywords: NO_KW, pages: [], agentMayChange: false },
      { id: 'mwst', label: T('VAT', 'MWST'), icon: 'vat', keywords: NO_KW, pages: [], agentMayChange: false },
    ],
  };
  const index = buildSettingsIndex(catalog, 'de-CH');
  const find = (q: string) => searchSettings(index, q, { typos: true, synonyms: SYNONYMS }).map((h) => h.entry.id);

  it('MwSt, MWST and Mehrwertsteuer find the same setting', () => {
    expect(find('MwSt')).toContain('vat.rate_mode');
    expect(find('MWST')).toContain('vat.rate_mode');
    expect(find('Mehrwertsteuer')).toContain('vat.rate_mode');
  });

  it('Logo and Rechnungsvorlage find the Vorlagen page', () => {
    expect(find('Logo')).toContain('document-templates');
    expect(find('Rechnungsvorlage')).toContain('document-templates');
  });

  it('Zahlungsfrist finds the Zahlungsbedingungen, Bankkonto the IBAN', () => {
    expect(find('Zahlungsfrist')).toContain('documents.terms_days');
    expect(find('Bankkonto')).toContain('bank.iban_check');
    expect(find('IBAN')).toContain('bank.iban_check');
  });

  it('without the table the same words find nothing', () => {
    expect(searchSettings(index, 'Zahlungsfrist', { typos: true }).map((h) => h.entry.id)).not.toContain('documents.terms_days');
    expect(searchSettings(index, 'Logo', { typos: true }).map((h) => h.entry.id)).not.toContain('document-templates');
  });
});
