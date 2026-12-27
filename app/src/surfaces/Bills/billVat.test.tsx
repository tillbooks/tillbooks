/**
 * D340 (bills-vat): the printed VAT is typed in the split line, only while the setting allows a difference. Figures are invented.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, ok, renderBills, writesOf } from './testKit';

const allow = (max: number) => (input: Record<string, unknown>) =>
  ok({ setting: { key: input.key, value: input.key === 'bills.vat_change_max_rappen' ? max : '' } });

async function openNew() {
  await userEvent.click(await screen.findByRole('button', { name: 'Rechnung erfassen' }));
  await userEvent.type(await screen.findByLabelText(/^Betrag/), '1081');
}

describe('bills-vat', () => {
  it('shows no pencil while the limit is 0', async () => {
    renderBills({ ...BASE, settings_get: allow(0) });
    await openNew();
    await waitFor(() => expect(document.querySelector('.bill-split .t-money')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'MWST laut Beleg' })).toBeNull();
  });

  it('asks the engine for the split with the typed VAT', async () => {
    const calls = renderBills({ ...BASE, settings_get: allow(5) });
    await openNew();
    await userEvent.click(await screen.findByRole('button', { name: 'MWST laut Beleg' }));
    const field = screen.getByRole('textbox', { name: 'MWST laut Beleg' });
    await userEvent.clear(field);
    await userEvent.type(field, '81.02{Enter}');
    await waitFor(() => expect(writesOf(calls, 'vat_preview').at(-1)).toMatchObject({ statedTaxMinor: 8102 }));
    expect(screen.getByText('laut Beleg')).toBeInTheDocument();
    // Another amount: the printed figure belonged to the old one.
    await userEvent.type(screen.getByLabelText(/^Betrag/), '0');
    await waitFor(() => expect(writesOf(calls, 'vat_preview').at(-1)).not.toHaveProperty('statedTaxMinor'));
  });
});
