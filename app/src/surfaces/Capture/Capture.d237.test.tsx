/**
 * D237 round 2 on the Belegeingang: a capture whose document shows no invoice date is ASKED for it
 * (`needs_bill_date`) instead of failing, and the next commit sends it as the target's `billDate`; a
 * two-rate bill (`needs_split`) shows the engine's proposed split as a list. The payloads are shaped
 * like `core/purchase/capture.ts` answers them; the supplier is invented.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import Capture from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const QUEUE = ok({
  captures: [
    { id: 'cap1', status: 'needs_review', qrPresent: true, swicoPresent: false, createdAt: '2026-03-01T09:00:00.000Z', targetKind: null, targetId: null, fields: [] },
  ],
});
const DETAIL = ok({
  documentId: 'file_1',
  capture: { id: 'cap1', status: 'needs_review', qrPresent: true, swicoPresent: false, createdAt: '2026-03-01T09:00:00.000Z', targetKind: null, targetId: null },
  fields: [
    { key: 'vendor_name', value: 'Talmühle Getreide AG', provenance: 'qr', confidence: 'high', superseded: false },
    { key: 'amount', value: { minor: 21620, currency: 'CHF' }, provenance: 'qr', confidence: 'high', superseded: false },
  ],
});
const READS: Canned = {
  list_captures: QUEUE,
  get_capture: DETAIL,
  list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
  list_contacts: ok({ contacts: [{ id: 'c_tal', name: 'Talmühle Getreide AG', partyRole: 'vendor' }] }),
  vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 0, formLine: '400', label: 'Vorsteuer Material', active: true }] }),
  list_vendor_bills: ok({ bills: [] }),
};

const CAPS: Capabilities = {
  whoami: { actor: 'u1', provisioned: true, isMember: true, memberId: 'm1', userId: 'u1', role: 'bookkeeper', capabilities: [CAP.manageFiles, CAP.post] },
  can: (c) => c === CAP.manageFiles || c === CAP.post,
  refresh: () => undefined,
};

function renderCapture(canned: Canned) {
  const transport: Transport = async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input as Record<string, unknown>) : entry;
  };
  render(
    <MemoryRouter initialEntries={['/capture-inbox?capture=cap1']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <TillClientProvider client={new TillClient(transport)}>
            <CapabilitiesContext.Provider value={CAPS}>
              <Capture />
            </CapabilitiesContext.Provider>
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

async function answerPickers() {
  await userEvent.type(screen.getByRole('combobox', { name: 'Lieferant zuordnen' }), 'Talm');
  await userEvent.keyboard('{Enter}');
  await userEvent.type(screen.getByRole('combobox', { name: 'Aufwandskonto' }), '4200');
  await userEvent.keyboard('{Enter}');
  await userEvent.click(screen.getByLabelText('Vorsteuer'));
  await userEvent.click(await screen.findByRole('option', { name: /^VST-M/ }));
}

describe('kr-use-capture-date: no invoice date on the paper', () => {
  it('asks for the date in the drawer, holds the commit until it is given, and sends it as billDate', async () => {
    const commits: Record<string, unknown>[] = [];
    renderCapture({
      ...READS,
      capture_commit: (input) => {
        commits.push(input);
        const target = input.target as Record<string, unknown>;
        if (target.billDate === undefined) {
          return { status: 422, body: { ok: false, error: 'needs_bill_date', captureId: 'cap1', field: 'billDate' } };
        }
        return ok({ captureId: 'cap1', targetKind: 'vendor_bill', targetId: 'vb_1' });
      },
      post_vendor_bill: () => ok({ vendorBillId: 'vb_1', status: 'posted' }),
    });
    const commit = await screen.findByRole('button', { name: 'Übernehmen und buchen' });
    await answerPickers();
    await waitFor(() => expect(commit).toBeEnabled());
    await userEvent.click(commit);
    // The ask, not a failure: the date field appears and the act waits for it.
    const date = await screen.findByLabelText('Rechnungsdatum');
    expect(commit).toBeDisabled();
    await userEvent.type(date, '2026-02-27');
    await waitFor(() => expect(commit).toBeEnabled());
    await userEvent.click(commit);
    await waitFor(() => expect(commits).toHaveLength(2));
    expect((commits[1]?.target as Record<string, unknown>).billDate).toBe('2026-02-27');
    // The named date is a new question: its own key, never the refused commit's.
    expect(commits[1]?.idempotencyKey).not.toBe(commits[0]?.idempotencyKey);
  });
});

describe('kr-use-capture-multirate: two VAT rates on one paper', () => {
  it('shows the engine’s proposed split, one line per rate with its code and figures', async () => {
    renderCapture({
      ...READS,
      capture_commit: () => ({
        status: 422,
        body: {
          ok: false,
          error: 'needs_split',
          captureId: 'cap1',
          proposedSplit: [
            { rate: 8.1, netMinor: 10000, taxMinor: 810, grossMinor: 10810, suggestedTaxCode: 'VST-M' },
            { rate: 2.6, netMinor: 10536, taxMinor: 274, grossMinor: 10810, suggestedTaxCode: 'VST-R' },
          ],
        },
      }),
    });
    const commit = await screen.findByRole('button', { name: 'Übernehmen und buchen' });
    await answerPickers();
    await waitFor(() => expect(commit).toBeEnabled());
    await userEvent.click(commit);
    const split = await screen.findByRole('region', { name: 'Vorschlag: eine Rechnung je MWST-Satz' });
    const lines = within(split).getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent('8.1 %');
    expect(lines[0]).toHaveTextContent('VST-M');
    expect(lines[0]).toHaveTextContent(/108\.10/);
    expect(lines[1]).toHaveTextContent('2.6 %');
    expect(lines[1]).toHaveTextContent('VST-R');
    expect(await screen.findByText(/mehr als einen MWST-Satz/)).toBeInTheDocument();
  });
});
