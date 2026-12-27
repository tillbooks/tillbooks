/** D342 (buy-proof): what a supplier owes before it is paid, on its contact page. */
import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { SupplierPapers } from './SupplierPapers';

function show(rule: string, papers: unknown[]) {
  const writes: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    if (action === 'list_vendor_papers') return { status: 200, body: { ok: true, asOf: '2026-07-19', rule, papers, owed: 0 } };
    writes.push({ action, input: input as Record<string, unknown> });
    return { status: 200, body: { ok: true } };
  };
  render(
    <MemoryRouter>
      <I18nProvider>
        <TillClientProvider client={new TillClient(transport)}>
          <SupplierPapers workspaceId="ws_test" contactId="v1" />
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return writes;
}
const PAPERS = [
  { paperId: 'p1', name: 'Bewilligung', state: 'missing', validUntil: null },
  { paperId: 'p2', name: 'Versicherungsnachweis', state: 'expired', validUntil: '2026-05-31' },
  { paperId: 'p3', name: 'Vertrag', state: 'ok', validUntil: '2027-05-31' },
];

describe('SupplierPapers', () => {
  it('shows nothing in a company that asks for no papers', async () => {
    show('off', PAPERS);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Unterlagen vor der Zahlung')).not.toBeInTheDocument();
  });

  it('says per paper what is there, asks for one, records one and drops one', async () => {
    const writes = show('hold', PAPERS);
    const items = await screen.findAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('BewilligungFehlt'),
      expect.stringContaining('Abgelaufen am 31.05.2026'),
      expect.stringContaining('Vorhanden, gültig bis 31.05.2027'),
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Unterlage verlangen' }));
    await userEvent.type(screen.getByRole('textbox', { name: /^Bezeichnung/ }), 'Zulassung{Enter}');
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ action: 'set_vendor_paper', input: { vendorId: 'v1', name: 'Zulassung' } });
    expect(writes[0]?.input).not.toHaveProperty('received');
    const permit = (await screen.findAllByRole('listitem'))[0] as HTMLElement;
    await userEvent.click(within(permit).getByRole('button', { name: 'Erhalten eintragen: Bewilligung' }));
    await userEvent.click(within(permit).getByRole('button', { name: 'Festhalten' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({ action: 'set_vendor_paper', input: { name: 'Bewilligung', received: true } });
    await userEvent.click(within((await screen.findAllByRole('listitem'))[2] as HTMLElement).getByRole('button', { name: 'Nicht mehr verlangen' }));
    await waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2]).toMatchObject({ action: 'drop_vendor_paper', input: { paperId: 'p3' } });
  });
});
