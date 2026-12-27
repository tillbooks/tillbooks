/**
 * D209 amendment: a list setting whose values have words (`agent.owner_word_excluded`, the dial families the
 * owner's word never approves) is the shared multi-select of its named values (the redesign's control for
 * `agent.settings_sections`), never a raw text field. SYNTHETIC.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../../i18n';
import type { SettingEntryView } from '../../lib/settings-index';
import { SettingControl, shapeOf } from './SettingControl';
import { pairsOf, sideOptions, sideWords } from './SodPairs';
import { SOD_RULES_TEMPLATE } from '../../../../src/core/access/sodTemplate.js';

const T = (en: string, de: string) => ({ en, 'de-CH': de });

const EXCLUDED = {
  key: 'agent.owner_word_excluded',
  schema: { type: 'string', maxLength: 200 },
  presentation: {
    area: 'agent',
    subgroup: T('Allowed', 'Darf'),
    label: T('Always your click, even on your word', 'Immer dein Klick, auch auf dein Wort'),
    valueLabels: { 'vat-file': T('File VAT', 'MWST einreichen'), share: T('Share', 'Freigeben'), 'plugin-install': T('Plugins', 'Plugins') },
    keywords: { en: [], 'de-CH': [] },
  },
} as unknown as SettingEntryView;

describe('SettingControl, a list of named values', () => {
  it('is the set shape; a text without value words stays a text field', () => {
    expect(shapeOf(EXCLUDED, 'de-CH')).toBe('set');
    expect(shapeOf({ ...EXCLUDED, presentation: { ...EXCLUDED.presentation, valueLabels: undefined } } as SettingEntryView, 'de-CH')).toBe('text');
  });

  it('shows the chosen names on the trigger, ticks each value, and unticking writes the list without it', async () => {
    const onChange = vi.fn();
    render(
      <I18nProvider>
        <SettingControl setting={EXCLUDED} value="vat-file,plugin-install,share" areas={[]} labelId="l" disabled={false} locale="de-CH" onChange={onChange} />
      </I18nProvider>,
    );
    const pick = screen.getByRole('combobox', { name: 'Immer dein Klick, auch auf dein Wort' });
    expect(pick).toHaveTextContent('MWST einreichen, Freigeben, Plugins');
    await userEvent.click(pick);
    await userEvent.click(screen.getByRole('option', { name: 'Freigeben' }));
    expect(onChange).toHaveBeenCalledWith('vat-file,plugin-install');
  });

  it('nothing chosen is stored as none, never an empty value the settings verbs refuse, and reads Keine', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <I18nProvider>
        <SettingControl setting={EXCLUDED} value="share" areas={[]} labelId="l" disabled={false} locale="de-CH" onChange={onChange} />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole('combobox'));
    await userEvent.click(screen.getByRole('option', { name: 'Freigeben' }));
    expect(onChange).toHaveBeenCalledWith('none');
    rerender(
      <I18nProvider>
        <SettingControl setting={EXCLUDED} value="none" areas={[]} labelId="l" disabled={false} locale="de-CH" onChange={onChange} />
      </I18nProvider>,
    );
    expect(screen.getByRole('combobox')).toHaveTextContent('Keine');
  });
});

const PAIRS = {
  key: 'access.sod_rules',
  schema: { type: 'string', maxLength: 2000 },
  default: SOD_RULES_TEMPLATE,
  presentation: {
    area: 'zugriff',
    subgroup: T('Rights', 'Rechte'),
    label: T('Pairs that should not sit in one role', 'Paare, die nicht in eine Rolle gehören'),
    keywords: { en: [], 'de-CH': [] },
  },
} as unknown as SettingEntryView;

const showPairs = (value: string, onChange = vi.fn(), disabled = false) => {
  render(
    <I18nProvider>
      <SettingControl setting={PAIRS} value={value} areas={[]} labelId="l" disabled={disabled} locale="de-CH" onChange={onChange} />
    </I18nProvider>,
  );
  return onChange;
};

describe('SettingControl, the pairs that should not sit in one role', () => {
  it('names every pair of the template in both languages, never an id', () => {
    for (const locale of ['de-CH', 'en'] as const) {
      const sides = pairsOf(SOD_RULES_TEMPLATE).flatMap((pair) => pair.split('+'));
      expect(sides).toHaveLength(10);
      const offered = new Map(sideOptions(locale).map((o) => [o.id, o.label]));
      for (const side of sides) expect(offered.get(side), `${side} has no ${locale} name`).toBe(sideWords(locale, side));
    }
  });

  it('shows how many hold and ticks one off by name; the rest of the text stays as it was', async () => {
    const onChange = showPairs(SOD_RULES_TEMPLATE);
    const field = screen.getByRole('combobox', { name: 'Paare, die nicht in eine Rolle gehören' });
    expect(field).toHaveTextContent('5 Paare');
    await userEvent.click(field);
    expect(screen.queryByText(/[a-z]_[a-z]/)).toBeNull();
    // Each right stands on its own line: joined with a word, one right that holds «und» itself read as two.
    const payroll = screen.getByRole('option', { name: /^Zugriff und Rollen verwalten/ });
    expect([...payroll.querySelectorAll('.settings-pair > span')].map((line) => line.textContent)).toEqual([
      'Zugriff und Rollen verwalten',
      'Einzelne Löhne, Auszahlungen und Lohnabrechnungen lesen und schreiben',
    ]);
    await userEvent.click(screen.getByRole('option', { name: 'Buchen, zusammen mit Buchungen prüfen und freigeben' }));
    expect(onChange).toHaveBeenCalledWith(SOD_RULES_TEMPLATE.replace(', post+review', ''));
  });

  it('adds a pair by two names, the second saves; a pair that holds is not offered twice', async () => {
    const onChange = showPairs('post+review');
    await userEvent.click(screen.getByRole('button', { name: 'Paar hinzufügen' }));
    // One field at a time, in the place of the count, each with its name above it.
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.getByText('Erstes Recht oder erste Aktion')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('combobox', { name: 'Erstes Recht oder erste Aktion' }), 'Buchen{Enter}');
    const second = screen.getByRole('combobox', { name: 'Zweites Recht oder zweite Aktion' });
    await userEvent.type(second, 'Buchungen prüfen');
    expect(screen.queryByRole('option', { name: 'Buchungen prüfen und freigeben' })).toBeNull();
    await userEvent.clear(second);
    await userEvent.type(second, 'Kontenplan verwalten{Enter}');
    expect(onChange).toHaveBeenCalledWith('post+review, post+manage_chart');
    // The field that held the focus is gone: the focus is back on the plus, not lost to the page.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Paar hinzufügen' })).toHaveFocus());
  });

  it('Escape leaves the add flow once the list is closed, and the focus returns to the plus', async () => {
    const onChange = showPairs('post+review');
    await userEvent.click(screen.getByRole('button', { name: 'Paar hinzufügen' }));
    await userEvent.type(screen.getByRole('combobox', { name: 'Erstes Recht oder erste Aktion' }), 'Buch');
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('combobox', { name: 'Erstes Recht oder erste Aktion' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('combobox', { name: 'Erstes Recht oder erste Aktion' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Paar hinzufügen' })).toHaveFocus());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the last pair (the API takes no empty list) instead of ending in a refusal', async () => {
    const onChange = showPairs('post+review');
    await userEvent.click(screen.getByRole('combobox'));
    const last = screen.getByRole('option', { name: 'Buchen, zusammen mit Buchungen prüfen und freigeben' });
    expect(last).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(last);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('held (no right): the count reads, nothing can be added', () => {
    showPairs('post+review', vi.fn(), true);
    expect(screen.getByRole('combobox')).toHaveTextContent('1 Paar');
    expect(screen.queryByRole('button', { name: 'Paar hinzufügen' })).toBeNull();
  });
});
