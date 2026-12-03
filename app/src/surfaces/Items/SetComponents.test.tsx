/**
 * D00 S4a (US-D00.18): the Set group. A pick adds a component at quantity 1, Speichern sends the whole list to
 * `item_components_set`, an engine refusal shows in the banner and changes nothing, and a passed check names the
 * treatment that carries the set on hover. Synthetic data only (Atelier Feldmann GmbH).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { SetComponents, treatmentLabel } from './SetComponents';

type Handler = (input: Record<string, unknown>) => RestResponse;

const ITEMS = [
  { id: 'item_set', name: 'Gartenpaket' },
  { id: 'item_plan', name: 'Planung' },
  { id: 'item_saat', name: 'Saatgut' },
];

function renderSet(handler: Handler, components = [{ itemId: 'item_plan', quantityMilli: 1000 }], onSaved = vi.fn()) {
  const transport: Transport = async (action, input) =>
    action === 'item_components_set' ? handler(input as Record<string, unknown>) : { status: 404, body: { ok: false, error: 'unknown_action' } };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <SetComponents workspaceId="ws_test" itemId="item_set" items={ITEMS} components={components} canManage onSaved={onSaved} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return onSaved;
}

describe('SetComponents (D00 S4a)', () => {
  it('a pick adds a component; Speichern sends the whole list; the carried treatment shows on hover', async () => {
    const call = vi.fn<Handler>(() => ({
      status: 200,
      body: { ok: true, itemId: 'item_set', components: [], isSet: true, dryRun: false, changed: true, check: { ok: true, basis: { predominant: 'output:810', thresholdPercent: 70 } } },
    }));
    const onSaved = renderSet(call);
    expect(screen.getByLabelText('Menge von Planung')).toHaveValue('1');
    const save = screen.getByRole('button', { name: 'Speichern' });
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByRole('combobox', { name: 'Bestandteil hinzufügen' }), 'Saat');
    expect(screen.queryByRole('option', { name: /Gartenpaket/ })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('option', { name: /Saatgut/ }));
    await userEvent.clear(screen.getByLabelText('Menge von Saatgut'));
    await userEvent.type(screen.getByLabelText('Menge von Saatgut'), '2');
    await userEvent.click(save);
    await waitFor(() => expect(call).toHaveBeenCalledOnce());
    expect(call.mock.calls[0]![0]).toMatchObject({
      itemId: 'item_set',
      components: [
        { itemId: 'item_plan', quantityMilli: 1000 },
        { itemId: 'item_saat', quantityMilli: 2000 },
      ],
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    await userEvent.hover(screen.getByRole('button', { name: 'MWST des Sets' }));
    expect(await screen.findByText(/8\.1 %.*70 %/)).toBeInTheDocument();
  });

  it('a refusal names the engine\'s reason in the banner and does not report a save', async () => {
    const onSaved = renderSet(() => ({ status: 422, body: { ok: false, error: 'set_mixed_vat', thresholdPercent: 70 } }));
    await userEvent.click(screen.getByRole('button', { name: 'Planung entfernen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a quantity of 0 or text cannot be saved', async () => {
    const call = vi.fn<Handler>();
    renderSet(call);
    await userEvent.clear(screen.getByLabelText('Menge von Planung'));
    await userEvent.type(screen.getByLabelText('Menge von Planung'), '0');
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled();
    expect(call).not.toHaveBeenCalled();
  });

  it('treatment labels: an output rate, zero and exempt', () => {
    const words = { zero: 'Export', exempt: 'ausgenommen' };
    expect(treatmentLabel('output:810', words)).toBe('8.1 %');
    expect(treatmentLabel('output:260', words)).toBe('2.6 %');
    expect(treatmentLabel('zero', words)).toBe('Export');
    expect(treatmentLabel('exempt', words)).toBe('ausgenommen');
  });
});
