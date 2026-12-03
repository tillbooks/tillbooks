/**
 * A settings Vorschlag says its value in words (hub judge r2, 02.12.2026): the engine's named value
 * (`setting.valueLabel`) wins over the generic words, so "Hast du Mitarbeitende?" reads "Hast du Mitarbeitende?
 * Nein", never "Hast du Mitarbeitende?: «no»". A label that is a question takes no colon; any other label keeps
 * "{setting}: {value}". Synthetic values only.
 */
import { describe, expect, it } from 'vitest';

import { settingChangeWords, subjectOf, type SettingChange, type VorschlagItem } from './vorschlagView';

const t = (key: string, params?: Record<string, string | number>) =>
  key === 'agent.vq.settingSubject' ? `${params?.setting}: ${params?.value}` : key === 'agent.vq.quoted' ? `«${params?.text}»` : key;

const item = (setting: SettingChange) => ({ payload: { key: setting.key, value: setting.value }, setting }) as unknown as VorschlagItem;

describe('settings Vorschlag in words', () => {
  const staff: SettingChange = {
    key: 'setup.staff',
    label: { 'de-CH': 'Hast du Mitarbeitende?', en: 'Do you have staff?' },
    value: 'no',
    current: 'unanswered',
    valueLabel: { 'de-CH': 'Nein', en: 'No' },
    currentLabel: { 'de-CH': 'Offen', en: 'Open' },
  };

  it('a question label reads label, space, named value: no "?:", no guillemets, no raw enum', () => {
    const de = subjectOf(t, 'de-CH', item(staff));
    expect(de).toBe('Hast du Mitarbeitende? Nein');
    expect(de).not.toMatch(/\?:|«|»|\bno\b/);
    expect(subjectOf(t, 'en', item(staff))).toBe('Do you have staff? No');
  });

  it('the detail says the current and the new value by name', () => {
    expect(settingChangeWords(t, 'de-CH', staff, 'current')).toBe('Offen');
    expect(settingChangeWords(t, 'de-CH', staff, 'value')).toBe('Nein');
  });

  it('a setting without named values keeps the generic words and the colon', () => {
    const plain: SettingChange = { key: 'x.limit', label: { 'de-CH': 'Grenze', en: 'Limit' }, value: 5 };
    expect(subjectOf(t, 'de-CH', item(plain))).toBe('Grenze: 5');
  });
});
