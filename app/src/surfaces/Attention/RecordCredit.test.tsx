/**
 * US-A21.6 (D233): "Zahlungseingang erfassen" in the Pendenzen header records a hand-typed incoming credit through
 * `record_incoming_credit` and asks the queue to reload, so the credit appears as a row of `qr_match`. A refusal
 * says why inside the dialog. Without `pay` the icon is disabled, never hidden. SYNTHETIC (Atelier Feldmann).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { RecordCredit } from './RecordCredit';

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function world(held: readonly string[], refuse = false) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const onRecorded = vi.fn();
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    if (action === 'list_bank_accounts') {
      return { status: 200, body: { ok: true as const, bankAccounts: [{ id: 'ba_1', name: 'Geschäftskonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF' }] } };
    }
    if (action === 'record_incoming_credit') {
      return refuse
        ? ({ status: 422, body: { ok: false, error: 'needs_bank_account' } } as RestResponse)
        : { status: 200, body: { ok: true as const, creditId: 'cr_1' } };
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps(held)}>
              <RecordCredit onRecorded={onRecorded} />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { calls, onRecorded };
}

beforeEach(() => {
  installMemoryStorage();
});

describe('RecordCredit', () => {
  it('records the typed credit on the only Bankkonto and reloads the queue', async () => {
    const { calls, onRecorded } = world(['pay']);
    await userEvent.click(screen.getByRole('button', { name: /Zahlungseingang erfassen/ }));
    const amount = await screen.findByRole('textbox', { name: 'Betrag' });
    await userEvent.type(amount, '1081.00');
    await userEvent.type(screen.getByRole('textbox', { name: 'Zahler' }), 'Feldmann Kunde AG');
    const save = screen.getByRole('button', { name: 'Erfassen' });
    await waitFor(() => expect(save).not.toBeDisabled());
    await userEvent.click(save);
    await waitFor(() => expect(onRecorded).toHaveBeenCalledTimes(1));
    const sent = calls.find((c) => c.action === 'record_incoming_credit');
    expect(sent?.input).toMatchObject({ bankAccountId: 'ba_1', amountMinor: 108100, payerName: 'Feldmann Kunde AG', currency: 'CHF' });
    expect(typeof sent?.input.idempotencyKey).toBe('string');
  });

  it('a refusal stays in the dialog and reloads nothing', async () => {
    const { onRecorded } = world(['pay'], true);
    await userEvent.click(screen.getByRole('button', { name: /Zahlungseingang erfassen/ }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Betrag' }), '10.00');
    const save = screen.getByRole('button', { name: 'Erfassen' });
    await waitFor(() => expect(save).not.toBeDisabled());
    await userEvent.click(save);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('without pay the icon is disabled, not hidden', () => {
    world([]);
    expect(screen.getByRole('button', { name: /Zahlungseingang erfassen/ })).toBeDisabled();
  });
});
