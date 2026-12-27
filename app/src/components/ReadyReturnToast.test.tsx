/** A03 §3b (US-A07.15): the line that says a booking went into a VAT return that is ready, whichever call made it. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { I18nProvider } from '../i18n';
import { TillClient } from '../lib/client';
import { ReadyReturnToast } from './ReadyReturnToast';

function Where() {
  const at = useLocation();
  return <output>{`${at.pathname}${at.search}`}</output>;
}

const answering = (body: Record<string, unknown>) => new TillClient(async () => ({ status: 200, body: body as never }));
const show = () =>
  render(
    <I18nProvider>
      <MemoryRouter initialEntries={['/invoices']}>
        <ReadyReturnToast />
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );

describe('ReadyReturnToast', () => {
  it('hears any call, names the period, stays through a click elsewhere, and opens the return', async () => {
    show();
    await act(async () => void (await answering({ ok: true, entryId: 'e1' }).call('issue_invoice', {})));
    expect(screen.queryByRole('button')).toBeNull();

    await act(async () => void (await answering({ ok: true, vatReturnReady: [{ period: '2026-Q3', by: 'exported', since: 'x', bookings: 1 }] }).call('issue_invoice', {})));
    expect(screen.getByText('Gebucht in Q3/2026. Die Abrechnung ist schon exportiert.')).toBeInTheDocument();
    await userEvent.click(document.body);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(screen.getByText('/mwst?period=2026-Q3')).toBeInTheDocument();
    expect(screen.queryByText(/Gebucht in/)).toBeNull();
  });

  it('says it differently once the return was handed in, and ignores a shape it does not know', async () => {
    show();
    await act(async () => void (await answering({ ok: true, vatReturnReady: [{ period: 7 }, null] }).call('post_entry', {})));
    expect(screen.queryByText(/Gebucht in/)).toBeNull();
    await act(async () => void (await answering({ ok: true, vatReturnReady: [{ period: '2026-Q3', by: 'handed_in' }] }).call('post_entry', {})));
    expect(screen.getByText('Gebucht in Q3/2026. Die Abrechnung ist schon eingereicht.')).toBeInTheDocument();
  });
});
