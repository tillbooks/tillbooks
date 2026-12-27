/**
 * Non-author critic, round 1, of «Eigene Felder» (head b45c872320). The findings are repaired, so each
 * probe is a plain test now. Report: docs/planning/critics/ui87-own-fields-critic.md. Invented data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { NewFieldRow } from './NewFieldRow';
import { valuesOf } from './fieldModel';
import type { FieldDefDto } from './CustomFieldRow';
import de from './messages.de-CH.json';

describe('F10: values a person tells apart', () => {
  it('keeps every rating that is typed', () => {
    expect(valuesOf('A+, A, A-')).toEqual(['A+', 'A', 'A-']);
  });
  it('keeps every size class that is typed', () => {
    expect(valuesOf('< 50, > 50')).toEqual(['< 50', '> 50']);
  });
  it('control: the same value twice is one', () => {
    expect(valuesOf('Gross, gross , Klein')).toEqual(['Gross', 'Klein']);
  });
});

describe('F3: a field with a third language that is no text', () => {
  const field = (fr: unknown): FieldDefDto => ({ fieldDefId: 'f1', entityKind: 'contact', key: 'gebiet', labelI18n: { 'de-CH': 'Gebiet', en: 'Area', fr } as unknown as Record<string, string>, type: 'text', options: null, required: false, defaultValue: null, sort: 0, archived: false, draft: true });
  const typeAName = async (fr: unknown) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      render(
        <I18nProvider>
          <MemoryRouter>
            <NewFieldRow entityKind="contact" fields={[field(fr)]} records={3} askEnglish={false} askKey={false} onCreate={async () => null} onOpen={() => undefined} onRestore={() => undefined} onClose={() => undefined} />
          </MemoryRouter>
        </I18nProvider>,
      );
      await userEvent.setup().type(screen.getByRole('textbox', { name: de.customization.name.new }), 'Messe');
      expect(screen.getByRole('textbox', { name: de.customization.name.new })).toHaveValue('Messe');
    } finally {
      quiet.mockRestore();
    }
  };
  it('control: a third language that is a text', () => typeAName('Région'));
  it('does not take the row down when a name is typed', () => typeAName(null));
});
