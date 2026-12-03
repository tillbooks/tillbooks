/**
 * D234 W3: the Serie editor's money riders. US-A12.12: a line picks an Artikel, the picked line waits for the
 * engine's fill (price shows "vom Artikel", the item's VAT code is shown at once) and keeps the item; the unit is
 * a field of its own. US-A12.13: the currency shows only when the book keeps a foreign one. Copy is read through
 * the catalogue, never typed here.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { RecurringEditor, EMPTY_EDITOR, type EditorValue } from './RecurringEditor';
import type { PickerItem } from '../Documents/ItemPicker';
import de from './messages.de-CH.json';

const FORM = de.recurring.form;
const ITEMS: PickerItem[] = [{ id: 'item_1', name: 'Gartenabo', sku: 'GA-1', defaultTaxCode: 'UST81' }];

function renderEditor(props: { currencies?: string[]; initial?: EditorValue; onSave?: (v: EditorValue) => void } = {}) {
  return render(
    <I18nProvider>
      <MemoryRouter>
        <RecurringEditor
          contacts={[{ id: 'contact_1', name: 'Gärtnerei Lindenhof' }]}
          taxCodes={[]}
          items={ITEMS}
          currencies={props.currencies ?? []}
          baseCurrency="CHF"
          initial={props.initial ?? { ...EMPTY_EDITOR, anchorDate: '2026-12-01' }}
          busy={false}
          errorCode={null}
          onSave={props.onSave ?? (() => {})}
          onCancel={() => {}}
        />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe('RecurringEditor W3: the item on a Serie line (US-A12.12)', () => {
  it('picking an item marks the line for the fill, keeps the item and shows its code', async () => {
    let saved: EditorValue | null = null;
    renderEditor({ onSave: (v) => (saved = v) });
    const field = screen.getByRole('combobox', { name: `${FORM.lineDescription} 1` });
    await userEvent.type(field, 'Garten');
    await userEvent.click(await screen.findByRole('option', { name: /Gartenabo/ }));
    expect(screen.getAllByPlaceholderText(FORM.fromItem).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: FORM.save }));
    expect(saved).not.toBeNull();
    const line = (saved as unknown as EditorValue).lines[0];
    expect(line).toMatchObject({ itemId: 'item_1', fill: true, taxCode: 'UST81', unitPrice: '' });
  });

  it('the unit is its own field and is kept', async () => {
    let saved: EditorValue | null = null;
    renderEditor({ onSave: (v) => (saved = v) });
    await userEvent.type(screen.getAllByLabelText(FORM.lineUnit)[0] as HTMLElement, 'Monat');
    await userEvent.click(screen.getByRole('button', { name: FORM.save }));
    expect((saved as unknown as EditorValue).lines[0]?.unit).toBe('Monat');
  });
});

describe('RecurringEditor W3: the currency (US-A12.13)', () => {
  it('stays hidden in a book that keeps only its base currency', () => {
    renderEditor();
    expect(screen.queryByRole('combobox', { name: FORM.currency })).toBeNull();
  });

  it('shows by itself when the book keeps a foreign currency', () => {
    renderEditor({ currencies: ['EUR'] });
    expect(screen.getByRole('combobox', { name: FORM.currency })).toBeInTheDocument();
  });

  it('shows on a Serie that already bills in one', () => {
    renderEditor({ initial: { ...EMPTY_EDITOR, currency: 'EUR' } });
    expect(screen.getByRole('combobox', { name: FORM.currency })).toBeInTheDocument();
  });
});
