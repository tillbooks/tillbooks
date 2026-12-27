/**
 * The two Payments confirms on the shared focus trap (`useFocusTrap`).
 *
 * Both are `aria-modal`, and neither held the keyboard: focus stayed on the page behind the scrim, Tab
 * walked through it, Escape did nothing, and a button disabled while its write ran dropped focus onto
 * <body>. Asserted on each dialog, then on the Werkbank with the write really in flight, because there
 * two traps meet and Escape must close only the one on top.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { installMemoryStorage } from '../../lib/test-support';
import { ConfirmDialog } from './ConfirmDialog';
import { PostConfirmDialog } from './PostConfirmDialog';
import Payments from './index';

import suggestMatches from './suggest-matches.fixture.json';
import previewPayment from './preview-payment.fixture.json';
import listPayments from './list-payments.fixture.json';
import listAccounts from './list-accounts.fixture.json';
import listBankAccounts from '../BankAccounts/list-bank-accounts.fixture.json';
import companyProfile from '../Setup/company-profile.fixture.json';

/** Two rendering ticks: focus leaves a disabled control at the next RENDER, so an instant check proves nothing. */
const frames = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));

const DIALOGS = {
  ConfirmDialog: { confirm: 'Stornieren', cancel: 'Abbrechen' },
  PostConfirmDialog: { confirm: 'Zahlung buchen', cancel: 'Abbrechen' },
} as const;

describe.each(['ConfirmDialog', 'PostConfirmDialog'] as const)('%s holds the keyboard', (which) => {
  const names = DIALOGS[which];
  const onCancel = vi.fn();
  const onConfirm = vi.fn();

  function Host({ open = true, busy = false }: { open?: boolean; busy?: boolean }) {
    return (
      <I18nProvider>
        <button type="button">Dahinter</button>
        {open &&
          (which === 'ConfirmDialog' ? (
            <ConfirmDialog message="Zahlung stornieren?" confirmLabel={names.confirm} busy={busy} onConfirm={onConfirm} onCancel={onCancel} />
          ) : (
            <PostConfirmDialog amount="CHF 120.00" busy={busy} onConfirm={onConfirm} onCancel={onCancel} />
          ))}
      </I18nProvider>
    );
  }

  beforeEach(() => {
    onCancel.mockClear();
    onConfirm.mockClear();
  });

  it('opens on the safe way out, and gives focus back to the opener', () => {
    const { rerender } = render(<Host open={false} />);
    const opener = screen.getByRole('button', { name: 'Dahinter' });
    opener.focus();
    rerender(<Host />);
    expect(screen.getByRole('button', { name: names.cancel })).toHaveFocus();
    rerender(<Host open={false} />);
    expect(opener).toHaveFocus();
  });

  it('keeps Tab inside, and Escape cancels without confirming', async () => {
    render(<Host />);
    const dialog = screen.getByRole('alertdialog');
    for (let i = 0; i < 4; i += 1) {
      await userEvent.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    await userEvent.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('holds focus while its write is in flight, and hands it back to the button', async () => {
    // LOADING-PROOF-EXEMPT: there is no request here: the test hands the dialog `busy` itself and asserts where the focus stands
    const { rerender } = render(<Host />);
    const confirm = screen.getByRole('button', { name: names.confirm });
    act(() => confirm.focus());
    rerender(<Host busy />);
    await frames();
    expect(screen.getByRole('alertdialog')).toHaveFocus();
    rerender(<Host />);
    await frames();
    expect(confirm).toHaveFocus();
  });
});

describe('the confirms over the Werkbank', () => {
  const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

  let release: (response: RestResponse) => void;

  beforeEach(() => {
    installMemoryStorage();
    release = () => {
      throw new Error('record_payment was never called');
    };
  });

  async function openConfirm() {
    const canned: Record<string, RestResponse> = {
      list_payments: ok(listPayments),
      suggest_payment_matches: ok(suggestMatches),
      preview_payment: ok(previewPayment),
      list_accounts: ok(listAccounts),
      list_contacts: ok({ contacts: [] }),
      list_bank_accounts: ok(listBankAccounts),
      get_company_profile: ok(companyProfile),
    };
    const transport: Transport = async (action) => {
      if (action === 'record_payment') return new Promise<RestResponse>((resolve) => (release = resolve));
      return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    render(
      <MemoryRouter initialEntries={['/payments/new']}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <TillClientProvider client={new TillClient(transport)}>
              <Routes>
                <Route path="/payments/*" element={<Payments />} />
              </Routes>
            </TillClientProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
    const werkbank = await screen.findByRole('dialog');
    await userEvent.type(within(werkbank).getByLabelText('Betrag'), '500');
    await waitFor(() => expect(within(werkbank).getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled());
    await userEvent.click(within(werkbank).getByRole('button', { name: 'Zahlung buchen' }));
    return { werkbank, confirm: await screen.findByRole('alertdialog') };
  }

  it('Escape closes only the confirm: no discard question, every value kept, the Werkbank holds focus', async () => {
    const { werkbank } = await openConfirm();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(within(werkbank).getByLabelText('Betrag')).toHaveValue('500');
    expect(werkbank).toContainElement(document.activeElement as HTMLElement);

    // The next Escape is the Werkbank's: it asks, and Escape on that question keeps editing.
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(within(werkbank).getByLabelText('Betrag')).toHaveValue('500');
  });

  it('a refused booking never leaves focus on the page: the confirm holds it, then the Werkbank', async () => {
    const { werkbank, confirm } = await openConfirm();
    await userEvent.click(within(confirm).getByRole('button', { name: 'Zahlung buchen' }));
    await frames();
    expect(confirm).toHaveFocus();

    await act(async () => release({ status: 422, body: { ok: false, error: 'period_locked', period: '2026-07' } }));
    expect(await within(werkbank).findByText(/Periode 2026-07 ist gesperrt/)).toBeInTheDocument();
    await frames();
    expect(werkbank).toContainElement(document.activeElement as HTMLElement);
  });
});
