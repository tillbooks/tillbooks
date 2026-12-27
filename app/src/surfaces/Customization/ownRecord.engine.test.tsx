/**
 * Own fields of a record, as picked on 24.12.2026 («Only what is compulsory at first», «Store and mark it»), on the REAL
 * engine (root `dist/`, built first): every call goes through `handleRest` and as JSON, as in the browser. Invented data.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { itemBook } from '../../../test-support/itemBook.mjs';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import Bills from '../Bills';
import { BillPanel } from '../Bills/BillPanel';
import type { VendorBill } from '../Bills/model';
import { ContactDrawer } from '../Contacts/ContactDrawer';
import { ContactEditor } from '../Contacts/ContactEditor';
import type { Contact } from '../Contacts/model';
import DocumentsSurface from '../Documents';
import { ProjectEditor } from '../Projects/ProjectEditor';
import type { ContactOption } from '../Projects/model';
import { OwnRecordFields } from './OwnRecordFields';

type Row = Record<string, unknown>;
let book: ReturnType<typeof itemBook>;
let calls: { action: string; input: Row }[];
let mayNot: string[];
/** A stored value whose answer is still on its way. */
let late: Promise<void> | null;
let defined = 0;

beforeAll(() => void itemBook(), 90_000);
beforeEach(() => {
  book = itemBook();
  calls = [];
  mayNot = [];
  late = null;
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const transport: Transport = async (action, input) => {
  const sent = JSON.parse(JSON.stringify(input)) as Row;
  calls.push({ action, input: sent });
  const res = JSON.parse(JSON.stringify(book.rest(action, sent))) as { status: number; body: Row };
  if (action === 'set_field_value' && late !== null) await late;
  if (action === 'whoami') res.body.capabilities = (res.body.capabilities as string[]).filter((c) => !mayNot.includes(c));
  return res as RestResponse;
};

const show = (what: ReactNode, path = '/') =>
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter initialEntries={[path]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                  <Route path="/bills/*" element={<Bills />} />
                  <Route path="*" element={what} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );

const define = (entityKind: string, key: string, name: string, type: string, more: Row = {}) => {
  book.run('define_field', { entityKind, key, labelI18n: { 'de-CH': name, en: name }, type, sort: (defined += 1), ...more });
};
const values = (entityKind: string, entityId: string): Row => Object.fromEntries((book.run('list_field_values', { entityKind, entityId }).values as { key: string; value: unknown }[]).map((v) => [v.key, v.value]));
const setting = (key: string, value: string) => book.run('settings_set', { key, value });
const contacts = () => book.run('list_contacts').contacts as unknown as Contact[];
const editor = (saved: () => void = () => undefined) => <ContactEditor mode="create" workspaceId={book.workspaceId} baseCurrency="CHF" onClose={() => undefined} onSaved={saved} />;
const person = userEvent.setup();

/** The fields a company of craftsmen might have on its contacts. */
function contactFields() {
  define('contact', 'region', 'Region', 'select', { options: ['Ost', 'West'], required: true });
  define('contact', 'limit', 'Rabattgrenze', 'money');
  define('contact', 'seit', 'Kunde seit', 'date');
  define('contact', 'werbung', 'Post erwünscht', 'bool', { defaultValue: true });
  define('contact', 'betreut', 'Betreut durch', 'contact_ref');
  define('contact', 'marken', 'Marken', 'multiselect', { options: ['Rot', 'Blau', 'Grün'] });
}

describe('a new record', () => {
  it('asks only for the compulsory own fields, right below the name, and stores the start values unasked', async () => {
    contactFields();
    show(editor());
    const region = await screen.findByRole('combobox', { name: 'Region' });
    const name = screen.getByLabelText('Name');
    expect(name.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByLabelText('Strasse').compareDocumentPosition(region) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(screen.queryByLabelText('Rabattgrenze')).toBeNull();
    expect(screen.queryByText('Eigene Felder')).toBeNull();
    await person.type(name, 'Muster Holzbau AG');
    await person.click(region);
    await person.click(await screen.findByRole('option', { name: 'West' }));
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(contacts().some((c) => c.name === 'Muster Holzbau AG')).toBe(true));
    expect(calls.find((c) => c.action === 'create_contact')?.input.customFields).toEqual({ region: 'West' });
    expect(values('contact', contacts().find((c) => c.name === 'Muster Holzbau AG')?.id ?? '')).toEqual({ region: 'West', werbung: true });
  }, 30_000);

  it('is stored without the compulsory field, and only `stop` holds it back at the field', async () => {
    contactFields();
    let saved = 0;
    show(editor(() => (saved += 1)));
    await screen.findByRole('combobox', { name: 'Region' });
    await person.type(screen.getByLabelText('Name'), 'Muster Gipser AG');
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(saved).toBe(1));
    cleanup();
    setting('customization.required_missing', 'stop');
    calls = [];
    show(editor(() => (saved += 1)));
    const region = await screen.findByRole('combobox', { name: 'Region' });
    await person.type(screen.getByLabelText('Name'), 'Muster Maler AG');
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Bitte ausfüllen.')).toBeInTheDocument();
    await waitFor(() => expect(region).toHaveFocus());
    expect([saved, calls.filter((c) => c.action === 'create_contact').length]).toEqual([1, 0]);
  }, 30_000);

  it('with the group: every field, its start value to be seen, and what cannot be read is said at the field', async () => {
    contactFields();
    setting('customization.field_place', 'group');
    show(editor());
    expect(await screen.findByRole('heading', { name: 'Eigene Felder' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Post erwünscht' })).toBeChecked();
    await person.type(screen.getByLabelText('Name'), 'Muster Metall AG');
    const limit = screen.getByLabelText('Rabattgrenze');
    await person.type(limit, 'viel');
    await person.type(screen.getByLabelText('Kunde seit'), '31.02.2037');
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Als Betrag eingeben, zum Beispiel 120.50')).toBeInTheDocument();
    expect(screen.getByText('Datum als TT.MM.JJJJ')).toBeInTheDocument();
    expect(calls.some((c) => c.action === 'create_contact')).toBe(false);
    await person.clear(limit);
    await person.type(limit, "1'250,5");
    await person.clear(screen.getByLabelText('Kunde seit'));
    await person.type(screen.getByLabelText('Kunde seit'), '1.2.2037');
    await person.click(screen.getByRole('checkbox', { name: 'Post erwünscht' }));
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(contacts().some((c) => c.name === 'Muster Metall AG')).toBe(true));
    expect(values('contact', contacts().find((c) => c.name === 'Muster Metall AG')?.id ?? '')).toEqual({ limit: 125050, seit: '2037-02-01', werbung: false });
  }, 30_000);

  it('a project asks below its name too', async () => {
    define('project', 'objekt', 'Objektnummer', 'text', { required: true });
    show(<ProjectEditor workspaceId={book.workspaceId} mode="create" contacts={contacts() as unknown as ContactOption[]} parentOptions={[]} baseCurrency="CHF" onClose={() => undefined} onSaved={() => undefined} />);
    await person.type(await screen.findByLabelText(/Objektnummer/), ' O-17 ');
    await person.type(screen.getByLabelText('Name'), 'Umbau Probehaus');
    await person.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'project_create')?.input.customFields).toEqual({ objekt: 'O-17' }));
    const made = (book.run('project_list').projects as { id: string; name: string }[]).find((p) => p.name === 'Umbau Probehaus');
    expect(values('project', made?.id ?? '')).toEqual({ objekt: 'O-17' });
  }, 30_000);

  it('a company without own fields sees nothing of them', async () => {
    show(editor());
    await waitFor(() => expect(calls.some((c) => c.action === 'list_field_defs')).toBe(true));
    expect(screen.queryByText(/Pflichtfeld|Eigene Felder/)).toBeNull();
  }, 30_000);
});

describe('an open record', () => {
  let closed: number;
  const drawer = () => {
    closed = 0;
    const contact = contacts().find((c) => c.id === book.customers[0]) as Contact;
    show(<ContactDrawer contact={contact} workspaceId={book.workspaceId} contacts={contacts()} onClose={() => (closed += 1)} onEdit={() => undefined} onChanged={() => undefined} />);
    return contact.id;
  };

  it('shows every own field, marks the compulsory empty one, and stores each with a click', async () => {
    contactFields();
    const id = drawer();
    const group = within(await screen.findByRole('region', { name: 'Eigene Felder' }));
    expect(group.getAllByRole('term').map((x) => x.textContent)).toEqual(['Region', 'Rabattgrenze', 'Kunde seit', 'Post erwünscht', 'Betreut durch', 'Marken']);
    expect(group.getByRole('button', { name: 'Region: fehlt' })).toHaveTextContent('fehlt');
    expect(group.getByRole('button', { name: 'Rabattgrenze: leer' })).toBeInTheDocument();

    await person.click(group.getByRole('button', { name: 'Region: fehlt' }));
    await person.click(await screen.findByRole('option', { name: 'Ost' }));
    expect(await group.findByRole('button', { name: 'Region: Ost' })).toBeInTheDocument();
    expect(await screen.findByText('«Region» geändert')).toBeInTheDocument();

    await person.click(group.getByRole('button', { name: 'Rabattgrenze: leer' }));
    await person.keyboard("-1'250.5{Enter}");
    expect(await group.findByRole('button', { name: /^Rabattgrenze: -1.250\.50$/ })).toBeInTheDocument();
    await person.click(group.getByRole('button', { name: 'Kunde seit: leer' }));
    await person.keyboard('3.4.2037{Enter}');
    expect(await group.findByRole('button', { name: 'Kunde seit: 03.04.2037' })).toBeInTheDocument();
    await person.click(group.getByRole('checkbox', { name: 'Post erwünscht' }));
    await person.click(group.getByRole('button', { name: 'Betreut durch: leer' }));
    await person.click(await screen.findByRole('option', { name: 'Muster Elektro AG' }));
    expect(await group.findByRole('button', { name: 'Betreut durch: Muster Elektro AG' })).toBeInTheDocument();
    await person.click(group.getByRole('button', { name: 'Marken: leer' }));
    await person.click(await screen.findByRole('option', { name: 'Blau' }));
    await person.click(await screen.findByRole('option', { name: 'Rot' }));
    await person.keyboard('{Escape}');
    expect(await group.findByRole('button', { name: 'Marken: Rot, Blau' })).toBeInTheDocument();
    expect(closed).toBe(0);
    expect(values('contact', id)).toEqual({ region: 'Ost', limit: -125050, seit: '2037-04-03', werbung: true, betreut: book.customers[1], marken: ['Rot', 'Blau'] });

    await person.click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(await group.findByRole('button', { name: 'Marken: leer' })).toBeInTheDocument();
    expect(values('contact', id)).not.toHaveProperty('marken');
  }, 60_000);

  it('a value that is none stays in its field with the reason, Escape puts the stored one back', async () => {
    define('contact', 'zahl', 'Mitarbeitende', 'number');
    drawer();
    await person.click(await screen.findByRole('button', { name: 'Mitarbeitende: leer' }));
    await person.keyboard('zwölf{Enter}');
    expect(await screen.findByText('Als Zahl eingeben, zum Beispiel 12.5')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Mitarbeitende' })).toHaveValue('zwölf');
    await person.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Mitarbeitende: leer' })).toBeInTheDocument();
    expect([calls.some((c) => c.action === 'set_field_value'), closed]).toEqual([false, 0]);
  }, 30_000);

  it('without the right everything is text, and the mark stays', async () => {
    contactFields();
    mayNot = ['manage_master_data'];
    drawer();
    const group = within(await screen.findByRole('region', { name: 'Eigene Felder' }));
    await waitFor(() => expect(group.queryAllByRole('button')).toEqual([]));
    expect(group.queryAllByRole('checkbox')).toEqual([]);
    expect(group.getByText('fehlt')).toBeInTheDocument();
    expect(group.getByText('Nein')).toBeInTheDocument();
  }, 30_000);

  it('another record shows its own values, never the ones of the record before', async () => {
    contactFields();
    book.run('set_field_value', { entityKind: 'contact', entityId: book.customers[0], fieldKey: 'region', value: 'Ost' });
    const at = (id: string | undefined) => <OwnRecordFields workspaceId={book.workspaceId} entityKind="contact" entityId={id ?? ''} />;
    const tree = show(at(book.customers[0]));
    expect(await screen.findByRole('button', { name: 'Region: Ost' })).toBeInTheDocument();
    tree.unmount();
    show(at(book.customers[1]));
    expect(await screen.findByRole('button', { name: 'Region: fehlt' })).toBeInTheDocument();
  }, 30_000);

  it('the next record is opened while the one before still stores: it shows its own fields, and they stay', async () => {
    define('contact', 'notiz', 'Notiz', 'text', { required: true });
    const [first = '', second = ''] = book.customers;
    let answer = () => undefined as void;
    late = new Promise((done) => (answer = done));
    function Side() {
      const [id, setId] = useState(first);
      return (
        <>
          <button type="button" onClick={() => setId(second)}>
            Nächster
          </button>
          <OwnRecordFields workspaceId={book.workspaceId} entityKind="contact" entityId={id} />
        </>
      );
    }
    show(<Side />);
    await person.click(await screen.findByRole('button', { name: 'Notiz: fehlt' }));
    await person.keyboard('Tor 3');
    const reads = () => calls.filter((c) => c.action === 'list_field_values' && c.input.entityId === first).length;
    const before = reads();
    await person.click(screen.getByRole('button', { name: 'Nächster' }));
    answer();
    await waitFor(() => expect(values('contact', first)).toEqual({ notiz: 'Tor 3' }));
    expect(await screen.findByRole('button', { name: 'Notiz: fehlt' })).toBeInTheDocument();
    await screen.findByText(/«?Notiz»?.*geändert/);
    expect(screen.getByRole('button', { name: 'Notiz: fehlt' })).toBeInTheDocument();
    expect(reads()).toBe(before);
    expect(values('contact', second)).toEqual({});
  }, 30_000);
});

describe('bills and documents', () => {
  it('an opened bill carries its fields', async () => {
    define('vendor_bill', 'kst', 'Baustelle', 'text', { required: true });
    const account = (book.run('list_accounts').accounts as { id: string; number: string }[]).find((a) => a.number === '6500')?.id;
    const made = book.run('create_vendor_bill', { vendorId: book.suppliers[0], billDate: '2037-01-05', amountMinor: 5405, amountIsGross: true, taxCode: 'none', expenseAccountId: account });
    const id = (made.vendorBillId ?? (made.bill as Row | undefined)?.id) as string;
    const bill = (book.run('list_vendor_bills').bills as unknown as VendorBill[]).find((b) => b.id === id) as VendorBill;
    const nothing = () => undefined;
    show(<BillPanel bill={bill} workspaceId={book.workspaceId} baseCurrency="CHF" canPost canPay onEdit={nothing} onPay={nothing} onCredit={nothing} onChanged={nothing} />);
    await person.click(await screen.findByRole('button', { name: 'Baustelle: fehlt' }));
    await person.keyboard('Halle 3{Enter}');
    await waitFor(() => expect(values('vendor_bill', id)).toEqual({ kst: 'Halle 3' }));
  }, 30_000);

  const invoice = () => (book.run('create_document', { type: 'invoice', contactId: book.customers[0], lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] }).document as { id: string }).id;

  it('the head of a draft names the field that is missing and leads to it', async () => {
    define('document', 'kommission', 'Kommission', 'text', { required: true });
    const id = invoice();
    show(null, `/documents/${id}`);
    await person.click(await screen.findByRole('button', { name: '«Kommission» fehlt' }, { timeout: 10_000 }));
    const field = await screen.findByRole('button', { name: 'Kommission: fehlt' });
    await waitFor(() => expect(field).toHaveFocus());
    await person.keyboard('{Enter}K-9{Enter}');
    await waitFor(() => expect(values('document', id)).toEqual({ kommission: 'K-9' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '«Kommission» fehlt' })).toBeNull());
  }, 60_000);

  it('under `stop` the main button waits for the field and says so; an issued one shows it still', async () => {
    define('document', 'kommission', 'Kommission', 'text', { required: true });
    setting('customization.required_missing', 'stop');
    const id = invoice();
    show(null, `/documents/${id}`);
    await screen.findByRole('button', { name: '«Kommission» fehlt' }, { timeout: 10_000 });
    const main = screen.getByRole('button', { name: 'Ausstellen' });
    await waitFor(() => expect(main).toHaveAttribute('aria-disabled', 'true'));
    await person.click(main);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kommission: fehlt' })).toHaveFocus());
    await person.keyboard('{Enter}K-9{Enter}');
    await waitFor(() => expect(main).toHaveAttribute('aria-disabled', 'false'));
    cleanup();
    book.run('issue_invoice', { invoiceId: id });
    show(null, `/documents/${id}`);
    expect(await screen.findByRole('button', { name: 'Kommission: K-9' }, { timeout: 10_000 })).toBeInTheDocument();
  }, 60_000);
});
