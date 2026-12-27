/**
 * C00 US-C00.40: «Vorlagen für Kunden» and the new customer's form on the REAL engine (root `dist/`, built first): a template is
 * made, filled, made the standard and taken over by a new customer. The page is the one picked on 24.12.2026: a new template
 * starts as a company in CHF with 30 days and German, stands at the end, and the page shows no note and no deletion. Invented data only.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import { itemBook } from '../../../test-support/itemBook.mjs';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { ContactEditor } from '../Contacts/ContactEditor';
import { ContactTemplates } from '.';

let book: ReturnType<typeof itemBook>;
let refused: (action: string) => string | undefined;
/** How long each call takes, in milliseconds. */
let slow = 0;
beforeAll(() => void itemBook(), 90_000);
beforeEach(() => {
  book = itemBook();
  refused = () => undefined;
  slow = 0;
});
afterEach(cleanup);

const transport: Transport = async (action, input) => {
  if (slow > 0) await new Promise((done) => setTimeout(done, slow));
  const no = refused(action);
  if (no !== undefined) return { status: 403, body: { ok: false, error: no } } as RestResponse;
  return book.rest(action, input as Record<string, unknown>) as unknown as RestResponse;
};
const mount = (page: React.ReactNode) =>
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter>{page}</MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
type Stored = { name: string; isDefault: boolean; values: Record<string, unknown> };
const stored = () => (book.rest('contact_templates', { workspaceId: book.workspaceId }).body as unknown as { templates: Stored[] }).templates.map(({ name, isDefault, values }) => ({ name, isDefault, values }));
const box = (name: string) => screen.getByRole('combobox', { name });
const pick = async (name: string, option: string | RegExp) => {
  await userEvent.click(box(name));
  await userEvent.click(await screen.findByRole('option', { name: option }));
};
const add = async () => userEvent.click(await screen.findByRole('button', { name: 'Neue Vorlage' }));
const PLAIN = { kind: 'company', defaultCurrency: 'CHF', paymentTermsDays: 30, lang: 'de-CH' };

it('a template is made, named and filled, each change stored at once, and a new customer takes it once it is the standard', async () => {
  // The segments offered are the ones the book uses.
  book.rest('create_contact', { workspaceId: book.workspaceId, partyRole: 'customer', name: 'Muster Beiz', segments: ['Gastro'], idempotencyKey: 'seg' });
  const page = mount(<ContactTemplates />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Neue Vorlage' })).toBeEnabled());
  await add();
  const name = await screen.findByLabelText('Name');
  await userEvent.clear(name);
  await userEvent.type(name, 'Gastro{Enter}');
  await waitFor(() => expect(stored()).toEqual([{ name: 'Gastro', isDefault: false, values: PLAIN }]));
  expect(box('Zahlungsfrist')).toHaveValue('30 Tage');
  await userEvent.clear(box('Zahlungsfrist'));
  await userEvent.type(box('Zahlungsfrist'), '30');
  await userEvent.click(await screen.findByRole('option', { name: /ab Monatsende/ }));
  await waitFor(() => expect(stored()[0]?.values).toEqual({ ...PLAIN, paymentTermsRule: 'month_end_days' }));
  await pick('Sprache', 'Französisch');
  await waitFor(() => expect(stored()[0]?.values).toMatchObject({ lang: 'fr-CH', paymentTermsDays: 30 }));
  await pick('Segment', 'Gastro');
  await waitFor(() => expect(stored()[0]?.values).toMatchObject({ segments: ['Gastro'] }));
  await userEvent.click(screen.getByRole('checkbox', { name: 'Gastro ist Standard' }));
  await waitFor(() => expect(stored()[0]?.isDefault).toBe(true));
  page.unmount();

  mount(<ContactEditor mode="create" workspaceId={book.workspaceId} baseCurrency="CHF" workspaceTermsDays={30} onClose={() => undefined} onSaved={() => undefined} />);
  await waitFor(() => expect(box('Vorlage')).toHaveTextContent('Gastro'));
  expect(box('Zahlungsfrist')).toHaveValue('30 Tage ab Monatsende');
  await userEvent.type(screen.getByLabelText('Name'), 'Gasthof Adler');
  await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
  await waitFor(() => {
    const made = (book.rest('list_contacts', { workspaceId: book.workspaceId }).body as unknown as { contacts: Record<string, unknown>[] }).contacts.find((c) => c.name === 'Gasthof Adler');
    expect(made).toMatchObject({ paymentTermsDays: 30, paymentTermsRule: 'month_end_days', lang: 'fr-CH', segments: ['Gastro'], defaultCurrency: 'CHF' });
  });
});

it('a change and the standard are stored with no note, the page offers no deletion, and what the form does not show stays', async () => {
  const values = { defaultCurrency: 'EUR', paymentTermsDays: 10, roles: ['Händler'] };
  book.rest('contact_template_save', { workspaceId: book.workspaceId, name: 'Export', values, idempotencyKey: 'k1' });
  mount(<ContactTemplates />);
  const row = async () => (await screen.findByText('Export')).closest('tr') as HTMLElement;
  await userEvent.click(within(await row()).getByRole('button', { name: /Export: Aufklappen/ }));
  await pick('Währung', '–');
  await waitFor(() => expect(stored()[0]?.values).toEqual({ paymentTermsDays: 10, roles: ['Händler'] }));
  await userEvent.click(screen.getByRole('checkbox', { name: 'Export ist Standard' }));
  await waitFor(() => expect(stored()[0]?.isDefault).toBe(true));
  await userEvent.click(screen.getByRole('checkbox', { name: 'Export ist Standard' }));
  await waitFor(() => expect(stored()[0]?.isDefault).toBe(false));
  expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  // LOADING-PROOF-EXEMPT: the role="status" asserted absent here is the note after a change, which the picked page does not have; the changes are asserted by what the book holds.
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: /Weitere Aktionen/ })).toBeNull();
  expect(screen.queryByText('Löschen')).toBeNull();
});

it('a new template stands at the end, whatever its name', async () => {
  book.rest('contact_template_save', { workspaceId: book.workspaceId, name: 'Zürich', values: {}, idempotencyKey: 'k1' });
  mount(<ContactTemplates />);
  await screen.findByText('Zürich');
  await add();
  await waitFor(() => expect(stored().map((x) => x.name).sort()).toEqual(['Neue Vorlage', 'Zürich']));
  await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /ist Standard/ }).map((x) => x.getAttribute('aria-label'))).toEqual(['Zürich ist Standard', 'Neue Vorlage ist Standard']));
});

it('two changes in a hurry and one made elsewhere are all kept', async () => {
  book.rest('contact_template_save', { workspaceId: book.workspaceId, name: 'Laden', values: {}, idempotencyKey: 'k1' });
  slow = 60;
  mount(<ContactTemplates />);
  await userEvent.click(within((await screen.findByText('Laden')).closest('tr') as HTMLElement).getByRole('button', { name: /Laden: Aufklappen/ }));
  const id = (book.rest('contact_templates', { workspaceId: book.workspaceId }).body as unknown as { templates: { id: string }[] }).templates[0]?.id;
  book.rest('contact_template_save', { workspaceId: book.workspaceId, templateId: id, values: { paymentTermsDays: 20 }, idempotencyKey: 'elsewhere' });
  await pick('Währung', 'EUR');
  await pick('Sprache', 'Französisch');
  await waitFor(() => expect(stored()[0]?.values).toEqual({ paymentTermsDays: 20, defaultCurrency: 'EUR', lang: 'fr-CH' }));
  await waitFor(() => expect(box('Sprache')).toHaveTextContent('Französisch'));
});

it('a change on a template that was deleted elsewhere is refused in words and the list shows it gone', async () => {
  book.rest('contact_template_save', { workspaceId: book.workspaceId, name: 'Laden', values: {}, idempotencyKey: 'k1' });
  mount(<ContactTemplates />);
  await userEvent.click(within((await screen.findByText('Laden')).closest('tr') as HTMLElement).getByRole('button', { name: /Laden: Aufklappen/ }));
  const id = (book.rest('contact_templates', { workspaceId: book.workspaceId }).body as unknown as { templates: { id: string }[] }).templates[0]?.id;
  book.rest('contact_template_delete', { workspaceId: book.workspaceId, templateId: id, idempotencyKey: 'elsewhere' });
  await pick('Sprache', 'Französisch');
  expect((await screen.findByRole('alert')).textContent).not.toBe('');
  await waitFor(() => expect(screen.queryByText('Laden')).toBeNull());
});
