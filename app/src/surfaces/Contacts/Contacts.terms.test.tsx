/**
 * D163 (owner pick, 04.10.2026): the contact's Zahlungsfrist tells "Standard" from "sofort".
 *
 * The engine stores a contact's terms as null ("no terms of its own, the workspace default from the
 * Firmenprofil applies") or a number of days, where 0 is "due immediately". The editor's terms field
 * says which in words: empty reads "Standard (30 Tage)" with the workspace default from
 * `get_company_profile`, and 0 reads "sofort". An emptied field on an existing contact sends `null`;
 * a new contact with an empty field sends no terms at all. A workspace switch closes the editor and
 * forgets the old workspace's Standard, and an answer to the old workspace's read speaks nowhere.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import Contacts from './index';

type CannedHandler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined && action === 'get_contact') {
      // The form that changes a contact asks the books itself: they hold what the list says.
      const { contacts } = (canned.list_contacts as RestResponse).body as unknown as { contacts: { id: string }[] };
      return ok({ contact: contacts.find(({ id }) => id === input?.contactId) });
    }
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

const CONTACTS = [
  { id: 'k1', partyRole: 'customer', name: 'Muster AG', defaultCurrency: 'CHF', paymentTermsDays: 30, address: null },
  { id: 'k2', partyRole: 'customer', name: 'Sofort AG', defaultCurrency: 'CHF', paymentTermsDays: 0, address: null },
  { id: 'k3', partyRole: 'vendor', name: 'Standard GmbH', defaultCurrency: 'CHF', paymentTermsDays: null, address: null },
];

const profile = (defaultPaymentTermsDays: number | null) => ok({ profile: { baseCurrency: 'CHF', defaultPaymentTermsDays } });

/** A control inside the provider that switches the workspace, as the header switcher does. */
function Switcher() {
  const { setWorkspaceId } = useWorkspace();
  return (
    <button type="button" onClick={() => setWorkspaceId('ws_other')}>
      switch
    </button>
  );
}

function renderContacts(canned: Canned, at = '/contacts') {
  const client = new TillClient(fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter initialEntries={[at]}>
            <Switcher />
            <Contacts />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const termsField = (dialog: HTMLElement) => within(dialog).getByLabelText('Zahlungsfrist');
/** What an empty field stands for. */
const standard = (el: HTMLElement) => el.getAttribute('placeholder');
const describedText = (el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? null;

async function openNew() {
  await screen.findByText('Muster AG');
  await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
  return screen.findByRole('dialog');
}

async function openEdit(name: string) {
  const row = (await screen.findByText(name)).closest('tr') as HTMLElement;
  await userEvent.click(within(row).getByRole('button', { name: `Weitere Aktionen für Kontakt ${name}` }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
  return screen.findByRole('dialog');
}

describe('D342: a link from another page to one contact', () => {
  it('opens that contact on «Finanzen», where a bill sends for a missing paper', async () => {
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30) }, '/contacts?contact=k3&tab=finance');
    const drawer = await screen.findByRole('dialog', { name: 'Standard GmbH' });
    expect(within(drawer).getByRole('tab', { name: 'Finanzen' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('D163: the Zahlungsfrist field, Standard versus sofort', () => {
  it('an empty field says the Firmenprofil Standard with its days; 0 says sofort', async () => {
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30) });
    const dialog = await openNew();
    const field = termsField(dialog);
    expect(field).toHaveValue('');
    await waitFor(() => expect(standard(field)).toBe('Standard (30 Tage)'));
    await userEvent.type(field, '0{Enter}');
    expect(field).toHaveValue('sofort');
    await userEvent.clear(field);
    await userEvent.type(field, '45{Enter}');
    expect(field).toHaveValue('45 Tage');
    // The words stand in the field, never under it; the (i) says what an empty one means.
    expect(field).not.toHaveAttribute('aria-describedby');
    const info = within(dialog).getByRole('button', { name: 'Info' });
    expect(describedText(info)).toContain('Standard-Zahlungsfrist aus dem Firmenprofil');
  });

  it('with no Standard set the empty field says sofort; with an unreadable profile it says only Standard', async () => {
    const first = renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(null) });
    let dialog = await openNew();
    await waitFor(() => expect(standard(termsField(dialog))).toBe('Standard (sofort)'));
    first.unmount();

    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: reject('internal_error', 500) });
    dialog = await openNew();
    expect(standard(termsField(dialog))).toBe('Standard');
  });

  it('a new contact with an empty field sends no terms; with 0 it sends 0', async () => {
    const createSpy = vi.fn<CannedHandler>(() => ok({ contact: { id: 'n1' } }));
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), create_contact: createSpy });
    let dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Neu AG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledOnce());
    // Undefined, which the wire (JSON) drops: the engine sees no terms and stores null.
    expect(createSpy.mock.calls[0][0].paymentTermsDays).toBeUndefined();
    expect(JSON.parse(JSON.stringify(createSpy.mock.calls[0][0]))).not.toHaveProperty('paymentTermsDays');

    dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Sofortzahler AG');
    await userEvent.type(termsField(dialog), '0');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    expect(createSpy.mock.calls[1][0].paymentTermsDays).toBe(0);
  });

  it('an existing contact: emptied sends null (back to Standard), a typed 0 is 0, a stored 0 is not said again', async () => {
    const updateSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), update_contact: updateSpy });
    let dialog = await openEdit('Muster AG');
    expect(termsField(dialog)).toHaveValue('30 Tage');
    await userEvent.clear(termsField(dialog));
    expect(standard(termsField(dialog))).toBe('Standard (30 Tage)');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledOnce());
    expect((updateSpy.mock.calls[0][0].patch as Record<string, unknown>).paymentTermsDays).toBeNull();

    dialog = await openEdit('Sofort AG');
    expect(termsField(dialog)).toHaveValue('sofort');
    await userEvent.type(within(dialog).getByLabelText('Name'), ' Zwei');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy.mock.calls[1][0].patch).toEqual({ name: 'Sofort AG Zwei' });

    dialog = await openEdit('Standard GmbH');
    expect(termsField(dialog)).toHaveValue('');
    expect(standard(termsField(dialog))).toBe('Standard (30 Tage)');
    await userEvent.type(termsField(dialog), '0');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(3));
    expect(updateSpy.mock.calls[2][0]).toMatchObject({ patch: { paymentTermsDays: 0, paymentTermsRule: 'days' }, expected: { paymentTermsDays: null, paymentTermsRule: 'days' } });
  });

  it.each([
    ['45{Enter}', '45 Tage', 45, 'days', 30, 'month_end_days', '30 Tage ab Monatsende'],
    ['45 Tage dann{Enter}', '45 Tage, dann Monatsende', 45, 'days_month_end', 45, 'month_end_days', '45 Tage ab Monatsende'],
    ['45{Enter}', '45 Tage', 45, 'days', null, null, ''],
  ])('the days and how they are counted are one answer: %s here: theirs is shown whole and can be taken', async (typed, mine, days, rule, theirDays, theirRule, theirs) => {
    const updateSpy = vi.fn<CannedHandler>((input) =>
      'paymentTermsRule' in (input.expected as object)
        ? { status: 409, body: { ok: false, error: 'value_changed', contactId: 'k1', changed: [{ field: 'paymentTermsDays', expected: 30, now: theirDays }, { field: 'paymentTermsRule', expected: 'days', now: theirRule }] } }
        : ok(),
    );
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), update_contact: updateSpy });
    const dialog = await openEdit('Muster AG');
    await userEvent.clear(termsField(dialog));
    await userEvent.type(termsField(dialog), typed);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledOnce());
    expect(updateSpy.mock.calls[0][0]).toMatchObject({ patch: { paymentTermsDays: days, paymentTermsRule: rule }, expected: { paymentTermsDays: 30, paymentTermsRule: 'days' } });
    const take = await within(dialog).findByRole('button', { name: theirs === '' ? /^Übernehmen: / : new RegExp(`: ${theirs}$`) });
    expect(termsField(dialog)).toHaveValue(mine);
    await userEvent.click(take);
    expect(termsField(dialog)).toHaveValue(theirs);
    // Left again, the field holds what was taken: the next save has nothing to say about the terms.
    await userEvent.tab();
    await userEvent.type(within(dialog).getByLabelText('Name'), ' Zwei');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy.mock.calls[1][0].patch).toEqual({ name: 'Muster AG Zwei' });
  });

  it('an emptied e-mail, VAT number or address is cleared, and one that was empty is not sent', async () => {
    const updateSpy = vi.fn<CannedHandler>(() => ok());
    const full = { ...CONTACTS[0], email: 'alt@muster.example', vatNumber: 'CHE-123.456.788 MWST', address: { street: 'Dorfstrasse', houseNo: '1', zip: '9999', city: 'Musterwil', country: 'CH' } };
    renderContacts({ list_contacts: ok({ contacts: [full, ...CONTACTS.slice(1)] }), get_company_profile: profile(30), update_contact: updateSpy });
    let dialog = await openEdit('Muster AG');
    for (const value of ['alt@muster.example', 'CHE-123.456.788 MWST', 'Dorfstrasse', '1', '9999', 'Musterwil', 'CH']) await userEvent.clear(within(dialog).getByDisplayValue(value));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledOnce());
    expect(updateSpy.mock.calls[0][0].patch).toMatchObject({ email: null, vatNumber: null, address: { street: '', houseNo: '', zip: '', city: '', country: '' } });

    dialog = await openEdit('Sofort AG');
    await userEvent.type(within(dialog).getByLabelText('Name'), ' Muster');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy.mock.calls[1][0]).toMatchObject({ patch: { name: 'Sofort AG Muster' }, expected: { name: 'Sofort AG' } });
    expect(Object.keys(updateSpy.mock.calls[1][0].patch as object)).toEqual(['name']);
  });

  it('a save with nothing changed writes nothing', async () => {
    const updateSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ list_contacts: ok({ contacts: [{ ...CONTACTS[0], defaultCurrency: null }] }), get_company_profile: profile(30), update_contact: updateSpy });
    const dialog = await openEdit('Muster AG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('what somebody else changed meanwhile stands under its field; the typed value stays, the next save has seen it', async () => {
    const other = { street: 'Bachweg', houseNo: '7', zip: '9998', city: 'Beispielwil', country: 'CH' };
    const refusal = { status: 422, body: { ok: false as const, error: 'value_changed', changed: [{ field: 'name', expected: 'Muster AG', now: 'Muster Holzbau' }, { field: 'address', expected: null, now: other }] } };
    let first = true;
    const updateSpy = vi.fn<CannedHandler>(() => (first ? ((first = false), refusal) : ok()));
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), update_contact: updateSpy });
    const dialog = await openEdit('Muster AG');
    await userEvent.type(within(dialog).getByLabelText('Name'), ' Zwei');
    await userEvent.type(within(dialog).getByLabelText('Ort'), 'Musterwil');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await within(dialog).findByText(/Inzwischen geändert: Muster Holzbau/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Inzwischen geändert: Bachweg 7, 9998 Beispielwil, CH/)).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('es wurde nichts gespeichert');
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Muster AG Zwei');
    // The address is taken as it stands now, the name is held to.
    await userEvent.click(within(dialog).getByRole('button', { name: /^Übernehmen: Bachweg 7/ }));
    expect(within(dialog).getByLabelText('Ort')).toHaveValue('Beispielwil');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy.mock.calls[1][0]).toMatchObject({ patch: { name: 'Muster AG Zwei' }, expected: { name: 'Muster Holzbau' } });
    expect(Object.keys(updateSpy.mock.calls[1][0].patch as object)).toEqual(['name']);
  });

  it('anything but a whole number of days is refused at the field, and nothing is written', async () => {
    const createSpy = vi.fn<CannedHandler>(() => ok({ contact: { id: 'n1' } }));
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), create_contact: createSpy });
    const dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Neu AG');
    await userEvent.type(termsField(dialog), '2.5');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(termsField(dialog)).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(termsField(dialog))).toBe('Die Zahlungsfrist ist eine ganze Zahl von Tagen, von 0 bis 365. 0 heisst sofort, leer heisst Standard.');
    await waitFor(() => expect(document.activeElement).toBe(termsField(dialog)));
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('critic M1: more than 365 days is refused at the field; 365 is sent', async () => {
    const createSpy = vi.fn<CannedHandler>(() => ok({ contact: { id: 'n1' } }));
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), create_contact: createSpy });
    const dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Lang AG');
    await userEvent.type(termsField(dialog), '366');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(termsField(dialog)).toHaveAttribute('aria-invalid', 'true');
    expect(createSpy).not.toHaveBeenCalled();
    await userEvent.clear(termsField(dialog));
    await userEvent.type(termsField(dialog), '365');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledOnce());
    expect(createSpy.mock.calls[0][0].paymentTermsDays).toBe(365);
  });

  it('critic M1: the engine\'s invalid_payment_terms_days lands on the terms field, not in a banner', async () => {
    renderContacts({
      list_contacts: ok({ contacts: CONTACTS }),
      get_company_profile: profile(30),
      create_contact: reject('invalid_payment_terms_days'),
    });
    const dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Neu AG');
    await userEvent.type(termsField(dialog), '10');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(termsField(dialog)).toHaveAttribute('aria-invalid', 'true'));
    expect(dialog.querySelector('.error-banner')).toBeNull();
  });
});

describe('A00 §12: how the days are counted is said in the field', () => {
  const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));

  it('plain days send no rule', async () => {
    const createSpy = vi.fn<CannedHandler>(() => ok({ contact: { id: 'n1' } }));
    renderContacts({ list_contacts: ok({ contacts: CONTACTS }), get_company_profile: profile(30), create_contact: createSpy });
    const dialog = await openNew();
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Neu AG');
    await userEvent.type(termsField(dialog), '30');
    await save(dialog);
    await waitFor(() => expect(createSpy).toHaveBeenCalledOnce());
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('paymentTermsRule');
  });

  it('a number offers its three ways with their due days; the one picked is sent, and emptied days take the rule along', async () => {
    const updateSpy = vi.fn<CannedHandler>(() => ok());
    const ruled = { id: 'k4', partyRole: 'customer', name: 'Ultimo AG', defaultCurrency: 'CHF', paymentTermsDays: 30, paymentTermsRule: 'days_month_end', address: null };
    renderContacts({ list_contacts: ok({ contacts: [...CONTACTS, ruled] }), get_company_profile: profile(30), update_contact: updateSpy });
    let dialog = await openEdit('Ultimo AG');
    expect(termsField(dialog)).toHaveValue('30 Tage, dann Monatsende');
    await userEvent.click(termsField(dialog));
    expect(screen.getAllByRole('option', { selected: true }).map((o) => o.textContent)).toEqual([expect.stringMatching(/^30 Tage, dann Monatsende\d\d\.\d\d\.\d{4}$/)]);
    await userEvent.keyboard('0');
    expect(screen.getAllByRole('option').map((o) => (o.textContent ?? '').replace(/[\d.]+$/, ''))).toEqual(['sofort', 'Monatsende']);
    await userEvent.keyboard('{Backspace}45');
    expect(screen.getAllByRole('option').map((o) => (o.textContent ?? '').replace(/[\d.]+$/, ''))).toEqual(['45 Tage', '45 Tage ab Monatsende', '45 Tage, dann Monatsende']);
    await userEvent.click(screen.getByRole('option', { name: /ab Monatsende/ }));
    expect(termsField(dialog)).toHaveValue('45 Tage ab Monatsende');
    await save(dialog);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledOnce());
    expect(updateSpy.mock.calls[0][0].patch).toMatchObject({ paymentTermsDays: 45, paymentTermsRule: 'month_end_days' });

    dialog = await openEdit('Ultimo AG');
    await userEvent.clear(termsField(dialog));
    await save(dialog);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy.mock.calls[1][0].patch).toMatchObject({ paymentTermsDays: null });
    expect(updateSpy.mock.calls[1][0].patch).toEqual({ paymentTermsDays: null, paymentTermsRule: 'days' });
  });

  it('an empty field says the company\'s standard with its rule', async () => {
    renderContacts({
      list_contacts: ok({ contacts: CONTACTS }),
      get_company_profile: (input) =>
        ok({ profile: { baseCurrency: 'CHF', defaultPaymentTermsDays: input.workspaceId === 'ws_other' ? 0 : 30, defaultPaymentTermsRule: 'month_end_days' } }),
    });
    const dialog = await openNew();
    await waitFor(() => expect(standard(termsField(dialog))).toBe('Standard (30 Tage ab Monatsende)'));
    await userEvent.click(screen.getByRole('button', { name: 'switch' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const next = await openNew();
    await waitFor(() => expect(standard(termsField(next))).toBe('Standard (Monatsende)'));
  });
});

describe('D163: a workspace switch', () => {
  it('closes an open editor and shows the NEW workspace its own Standard', async () => {
    renderContacts({
      list_contacts: ok({ contacts: CONTACTS }),
      get_company_profile: (input) => profile(input.workspaceId === 'ws_other' ? 10 : 30),
    });
    const dialog = await openNew();
    await waitFor(() => expect(standard(termsField(dialog))).toBe('Standard (30 Tage)'));
    await userEvent.click(screen.getByRole('button', { name: 'switch' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const next = await openNew();
    await waitFor(() => expect(standard(termsField(next))).toBe('Standard (10 Tage)'));
  });

  it('an answer to the old workspace\'s read that lands after the switch is dropped', async () => {
    let releaseOld: (() => void) | null = null;
    renderContacts({
      list_contacts: ok({ contacts: CONTACTS }),
      get_company_profile: (input) => {
        if (input.workspaceId === 'ws_other') return profile(10);
        // The first workspace's profile answers only when the test says so, after the switch.
        return new Promise<RestResponse>((resolve) => {
          releaseOld = () => resolve(profile(30));
        });
      },
    });
    await waitFor(() => expect(releaseOld).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'switch' }));
    const dialog = await openNew();
    await waitFor(() => expect(standard(termsField(dialog))).toBe('Standard (10 Tage)'));
    await act(async () => {
      releaseOld?.();
    });
    expect(standard(termsField(dialog))).toBe('Standard (10 Tage)');
  });
});
