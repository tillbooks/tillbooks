/**
 * D232 S3a (A10 US-A10.7, critic minor 6): the recurring template is a sales line. Its picker offers no
 * purchase code, and a schedule written before the rule that still holds one shows it flagged as the
 * selected value, never as an empty trigger.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { RecurringEditor, EMPTY_EDITOR } from './RecurringEditor';
import type { VatCode } from '../Vat/types';
import vat from '../Vat/messages.de-CH.json';

const CODES: VatCode[] = [
  { code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatzsteuer 8.1% (Normalsatz)', active: true },
  { code: 'VST-M', kind: 'input', rateBp: 0, formLine: '400', label: 'Vorsteuer Material', active: true },
];

function renderWith(taxCode: string) {
  return render(
    <I18nProvider>
      <MemoryRouter>
        <RecurringEditor
          contacts={[{ id: 'contact_1', name: 'Atelier Feldmann GmbH' }]}
          taxCodes={CODES}
          initial={{ ...EMPTY_EDITOR, contactId: 'contact_1', lines: [{ description: 'Wartung', quantity: '1', unitPrice: '100.00', taxCode }] }}
          busy={false}
          errorCode={null}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </MemoryRouter>
    </I18nProvider>,
  );
}

describe('RecurringEditor, sales codes only (D232 S3a)', () => {
  it('a stored purchase code shows as the flagged selected value, with the wrong-direction reason', () => {
    renderWith('VST-M');
    const select = document.getElementById('recurring-vat-0') as HTMLElement;
    expect(select).toHaveTextContent('VST-M');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(vat.vat.error.wrongDirection);
  });

  it('the picker offers no purchase code to choose', async () => {
    renderWith('UST81');
    const select = document.getElementById('recurring-vat-0') as HTMLElement;
    expect(select).not.toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(select);
    expect(screen.getByRole('option', { name: /UST81/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /VST-M/ })).not.toBeInTheDocument();
  });
});
