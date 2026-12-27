/** The issue dialog stores the company's address only against the one it showed (profile-address.md, 1.4). */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import issueFixture from './issue-invoice.fixture.json';

// The other editor a person can choose; the invoice page's own popup is in page/addressSeen.test.tsx.
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const theirs = { street: 'Hafenweg', buildingNo: '1', zip: '4057', town: 'Basel', country: 'CH' };

describe('the company address in the issue dialog', () => {
  const settled = () => act(() => new Promise((done) => setTimeout(done, 650)));
  /** The dialog with an address typed and refused, because somebody stored theirs. */
  async function refused(sent: Record<string, unknown>[], onIssue: () => void) {
    const canned: Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)> = {
      list_contacts: ok({ contacts: [{ id: 'ct_1', name: 'Muster AG', address: { street: 'Musterweg', houseNo: '7', zip: '3000', city: 'Bern', country: 'CH' } }] }),
      vat_codes: ok({ taxCodes: [{ code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Normalsatz 8.1%', active: true }] }),
      list_documents: ok({ documents: [] }),
      get_company_profile: ok({ profile: { name: 'Beispiel GmbH', creditorName: 'Beispiel GmbH', creditorIban: 'CH4431999123000889012', creditorAddress: null, baseCurrency: 'CHF', addressVersion: 'v1' } }),
      vat_preview: (input) => ok({ kind: 'output', netMinor: Number(input.amountMinor), taxMinor: 1215, grossMinor: 16215, rateBp: 810, deductible: false, formLine: '303', trace: { taxCode: 'UST81', taxBaseMinor: 15000, taxAmountMinor: 1215 } }),
      create_document: ok({ document: { id: 'doc_1', type: 'invoice', status: 'draft' } }),
      update_document: ok({ document: { id: 'doc_1', type: 'invoice', status: 'draft' } }),
      set_creditor_profile: (input) => {
        sent.push(input);
        if (sent.length > 1) return ok({ addressVersion: 'v3' });
        return { status: 409, body: { ok: false, error: 'address_changed_since', current: { address: theirs, version: 'v2', at: null, by: null } } } as unknown as RestResponse;
      },
      issue_invoice: () => {
        onIssue();
        return ok({ ...issueFixture });
      },
    };
    const client = new TillClient(async (action, input) => {
      const entry = canned[action];
      if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
      return typeof entry === 'function' ? entry(input) : entry;
    });
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter initialEntries={['/documents/new']}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await userEvent.click(await screen.findByLabelText('Kunde'));
    await userEvent.click(screen.getByRole('option', { name: 'Muster AG' }));
    await waitFor(() => expect(screen.getByLabelText('MWST 1')).toHaveTextContent(/UST81$/));
    await userEvent.click(screen.getByLabelText('Einzelpreis 1'));
    await userEvent.paste('150');
    await screen.findByLabelText('MWST-Übersicht');
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Rechnung ausstellen' }));
    await userEvent.clear(dialog.getByRole('textbox', { name: 'Name' }));
    for (const [name, value] of [['Name', 'Beispiel Rechnungen'], ['Strasse', 'Seestrasse'], ['Nr.', '12'], ['PLZ', '9998'], ['Ort', 'Musterwil']] as const) await userEvent.type(dialog.getByRole('textbox', { name }), value);
    const issue = dialog.getByRole('button', { name: 'Speichern und ausstellen' });
    issue.focus();
    await userEvent.keyboard('{Enter}');
    await dialog.findByText('Hafenweg 1, 4057 Basel, Schweiz');
    // The second Enter of a hurried pair, and any press on the button while the question stands.
    await userEvent.keyboard('{Enter}');
    await userEvent.click(issue);
    expect(issue).toBeDisabled();
    expect(dialog.getByText('Seestrasse 12, 9998 Musterwil, Schweiz')).toBeInTheDocument();
    expect(sent.map((x) => x.seen)).toEqual(['v1']);
    return dialog;
  }

  it('«Deine nehmen» issues nothing by itself; the press after it stores mine against theirs and issues', async () => {
    const sent: Record<string, unknown>[] = [];
    let issued = 0;
    const dialog = await refused(sent, () => (issued += 1));
    await settled();
    await userEvent.click(dialog.getByRole('button', { name: 'Deine nehmen' }));
    const issue = dialog.getByRole('button', { name: 'Speichern und ausstellen' });
    await userEvent.click(issue);
    expect([sent.length, issued]).toEqual([1, 0]);
    await settled();
    await userEvent.click(issue);
    await waitFor(() => expect(issued).toBe(1));
    expect(sent[1]).toMatchObject({ seen: 'v2', address: { street: 'Seestrasse', town: 'Musterwil' } });
  });

  it('«Gespeicherte lassen» sends no address; a name typed beside it stays to be stored', async () => {
    const sent: Record<string, unknown>[] = [];
    let issued = 0;
    const dialog = await refused(sent, () => (issued += 1));
    await settled();
    await userEvent.click(dialog.getByRole('button', { name: 'Gespeicherte lassen' }));
    expect(dialog.queryByRole('textbox', { name: 'Strasse' })).toBeNull();
    expect(dialog.getByRole('textbox', { name: 'Name auf Rechnung' })).toHaveValue('Beispiel Rechnungen');
    await settled();
    await userEvent.click(dialog.getByRole('button', { name: 'Speichern und ausstellen' }));
    await waitFor(() => expect(issued).toBe(1));
    expect(sent[1]).toMatchObject({ creditorName: 'Beispiel Rechnungen' });
    expect(sent[1]).not.toHaveProperty('address');
  });

  it('that name emptied is given up: the invoice is issued and the stored one stays', async () => {
    const sent: Record<string, unknown>[] = [];
    let issued = 0;
    const dialog = await refused(sent, () => (issued += 1));
    await settled();
    await userEvent.click(dialog.getByRole('button', { name: 'Gespeicherte lassen' }));
    await userEvent.clear(dialog.getByRole('textbox', { name: 'Name auf Rechnung' }));
    await settled();
    await userEvent.click(dialog.getByRole('button', { name: /usstellen$/ }));
    await waitFor(() => expect(issued).toBe(1));
    expect(sent).toHaveLength(1);
  });

  it.each(['the question stands', '«Deine nehmen» is not stored yet'])('cancelled while %s and opened again, the dialog knows the address the book holds', async (when) => {
    const dialog = await refused([], () => {});
    if (when !== 'the question stands') {
      await settled();
      await userEvent.click(dialog.getByRole('button', { name: 'Deine nehmen' }));
    }
    await userEvent.click(dialog.getByRole('button', { name: 'Abbrechen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
    const again = within(await screen.findByRole('alertdialog', { name: 'Rechnung ausstellen' }));
    expect(again.queryByRole('textbox', { name: 'Strasse' })).toBeNull();
    expect(again.queryByText(/ohne (Zahlteil|QR)/)).toBeNull();
  });
});
