/**
 * US-A21.6 and US-A14.12 (D233): the QR auto-apply dial and the write-off threshold on Einstellungen › Bank. The
 * dial switches through `set_qr_auto_apply` and reads back from `list_unmatched_incoming`; the threshold is set
 * through `set_write_off_threshold`; without the verb's right each control is disabled with a padlock, never
 * hidden. SYNTHETIC.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { PaymentDials } from './PaymentDials';

function caps(held: readonly string[]): Capabilities {
  return {
    whoami: { actor: 'studio', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'owner', capabilities: [...held] },
    can: (capability) => held.includes(capability),
    refresh: () => undefined,
  };
}

function world(held: readonly string[]) {
  const state = { autoApply: false, thresholdMinor: 100 };
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const body = (b: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true as const, ...b } });
    if (action === 'list_unmatched_incoming') return body({ items: [], counts: {}, autoApply: state.autoApply, writeOffThresholdMinor: state.thresholdMinor, filtered: true });
    if (action === 'set_qr_auto_apply') {
      state.autoApply = (input as { autoApply: boolean }).autoApply;
      return body({ autoApply: state.autoApply });
    }
    if (action === 'set_write_off_threshold') {
      state.thresholdMinor = (input as { thresholdMinor: number }).thresholdMinor;
      return body({ writeOffThresholdMinor: state.thresholdMinor });
    }
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={caps(held)}>
              <PaymentDials />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { state, calls };
}

beforeEach(() => {
  installMemoryStorage();
});

describe('PaymentDials', () => {
  it('switches the QR auto-apply dial on through set_qr_auto_apply', async () => {
    const { state, calls } = world(['manage_settings', 'pay']);
    const on = await screen.findByRole('radio', { name: 'Ein' });
    await waitFor(() => expect(on).not.toBeDisabled());
    await userEvent.click(on);
    await waitFor(() => expect(state.autoApply).toBe(true));
    expect(calls.find((c) => c.action === 'set_qr_auto_apply')?.input.autoApply).toBe(true);
  });

  it('sets the write-off threshold through set_write_off_threshold, in Rappen', async () => {
    const { state } = world(['manage_settings', 'pay']);
    const field = await screen.findByRole('textbox', { name: 'Ausbuchung mit einem Klick bis' });
    await waitFor(() => expect(field).toHaveValue('1.00'));
    await userEvent.clear(field);
    await userEvent.type(field, '5.00{Enter}');
    await waitFor(() => expect(state.thresholdMinor).toBe(500));
  });

  it('without the rights both controls are disabled, not hidden', async () => {
    world([]);
    const field = await screen.findByRole('textbox', { name: 'Ausbuchung mit einem Klick bis' });
    expect(field).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Ein' })).toBeDisabled();
  });
});
