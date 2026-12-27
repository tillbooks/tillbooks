/**
 * US-A14.28 (D344): what was taken off an invoice stands on the payment's detail, with its day and its reason. The page offers
 * no act for it yet: the owner picks the screen first (rule of 24.12.2026).
 */
import { it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { installMemoryStorage } from '../../lib/test-support';

import { PaymentDetail } from './PaymentDetail';
import type { Payment } from './model';

import getPayment from './get-payment.fixture.json';

const BASE = getPayment.payment as unknown as Payment;
const RELEASED: Payment = {
  ...BASE,
  allocations: [],
  onAccountMinor: BASE.amountMinor,
  releasedAllocations: [{ ...BASE.allocations[0], releasedAt: '2026-07-19T23:30:00.000Z', releasedBy: 'user_1', releaseReason: 'Falsche Rechnung' }],
};

beforeEach(() => {
  installMemoryStorage();
});

it('says what was taken off an invoice, when and why', async () => {
  const transport: Transport = async () => ({ status: 200, body: { ok: true, payment: RELEASED } });
  render(
    <MemoryRouter>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <PaymentDetail paymentId="pay_1" />
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  expect(await screen.findByText('gelöst am 20.07.2026, Falsche Rechnung')).toBeInTheDocument();
});
