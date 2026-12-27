/**
 * The company profile by channel, against a small engine that keeps what is written to it. The shapes come from the
 * fixtures the root suite pins to the live engine (`test/setup/profile-fixture.test.mjs`).
 */
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { axe } from 'jest-axe';

import { WorkspaceProvider, useWorkspace } from '../../../app/workspace';
import { I18nProvider } from '../../../i18n';
import { CapabilitiesProvider } from '../../../lib/CapabilitiesProvider';
import { TillClient, type RestResponse } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider, resetPrefsModuleForTests } from '../../../lib/prefs';
import { recordedOk } from '../../../lib/test-support';
import fixture from '../company-profile.fixture.json';
import contract from '../creditor-error-contract.json';
import workspacesFixture from '../workspaces.fixture.json';
import { isQrIban, type Change, type Profile } from './model';
import { AddressWaits } from './AddressWaits';
import { ProfilePage } from './ProfilePage';

type Body = Record<string, unknown> & { ok: boolean };
let profile: Profile;
let biller: string | null;
let changes: Change[];
let acts = 0;
/** Moves with every address that is stored. */
let version = 1;
let calls: { verb: string; input: Record<string, unknown> }[];
/** Verbs that answer something else than the small engine below. */
let answers: Record<string, Body>;
/** The setting `company.invoice_name_follows`. */
let followSetting: boolean;
/** The preference `setup.profile_saving`; null leaves the page without a preference at all. */
let saving: 'at_once' | 'button' | null;

const READS = ['whoami', 'get_company_profile', 'get_ebill_config', 'list_workspaces', 'list_members', 'settings_get', 'settings_list', 'prefs_get', 'prefs_list'];
const written = () => calls.filter((c) => !READS.includes(c.verb)).map(({ verb, input: { workspaceId: _, ...rest } }) => [verb, rest]);

const ADDRESS = ['street', 'buildingNo', 'zip', 'town', 'country'];
const flat = (): Record<string, string | null> => {
  const p = profile as Record<string, unknown>;
  const text = (v: unknown) => (v == null ? null : String(v));
  return {
    ...Object.fromEntries(['name', 'creditorName', 'uid', 'mwstNo', 'defaultPaymentTermsDays', 'legalForm', 'baseCurrency', 'fiscalYearStart'].map((f) => [f, text(p[f])])),
    iban: text(p.creditorIban),
    ...Object.fromEntries(ADDRESS.map((f) => [f, text((p.creditorAddress as Record<string, unknown> | null)?.[f])])),
  };
};
/** Runs a write and keeps one line per changed field, all under the act the answer names. */
function write(run: () => void): Body {
  const before = flat();
  run();
  const after = flat();
  const act = `act${(acts += 1)}`;
  const rows = Object.keys(after).filter((f) => before[f] !== after[f]).map((field) => ({ id: `${act}-${field}`, act, field, before: before[field] ?? null, after: after[field] ?? null, actor: 'studio', proposedBy: null, at: '2026-12-02T09:00:00.000Z' }));
  changes = [...rows, ...changes];
  return rows.length === 0 ? { ok: true } : { ok: true, act };
}

function engine(verb: string, input: Record<string, unknown>): Body {
  if (answers[verb] !== undefined) return answers[verb];
  switch (verb) {
    case 'get_company_profile':
      return recordedOk({ ok: true, profile: { ...profile, addressVersion: `v${version}`, changeCount: changes.length, invoiceNameFollows: followSetting && profile.creditorName === profile.name }, changes }) as Body;
    case 'get_ebill_config':
      return { ok: true, config: biller === null ? null : { billerPid: biller } };
    case 'list_workspaces':
      return recordedOk(workspacesFixture) as Body;
    case 'update_company_profile':
      return write(() => {
        const { workspaceId: _, invoiceName, vatNumber, ...rest } = input;
        const follows = invoiceName === 'same' || (rest.name !== undefined && profile.creditorName === profile.name && followSetting);
        const number = vatNumber === 'same' || (vatNumber === 'follow' && (profile.mwstNo === null || profile.mwstNo === `${profile.uid} MWST`));
        profile = { ...profile, ...rest } as Profile;
        if (follows) profile = { ...profile, creditorName: profile.name ?? null };
        if (number) profile = { ...profile, mwstNo: profile.uid === null ? null : `${profile.uid} MWST` };
      });
    case 'set_creditor_profile': {
      const same = input.address !== undefined && JSON.stringify(input.address) === JSON.stringify(profile.creditorAddress);
      if (input.address !== undefined && !same) {
        if (input.seen !== `v${version}`) return { ok: false, error: 'address_changed_since', current: { address: profile.creditorAddress, version: `v${version}`, at: '2026-12-02T09:00:00.000Z', by: 'agent' } };
        version += 1;
      }
      const done = write(() => {
        if (input.creditorName !== undefined) profile = { ...profile, creditorName: input.creditorName as string };
        if (input.address !== undefined) profile = { ...profile, creditorAddress: input.address as Profile['creditorAddress'] };
        if (input.iban !== undefined) profile = { ...profile, creditorIban: input.iban as string };
        if (input.removeIban === true) profile = { ...profile, creditorIban: null };
      });
      return input.address === undefined ? done : { ...done, addressVersion: `v${version}` };
    }
    case 'set_ebill_config':
      biller = input.remove === true ? null : (input.billerPid as string);
      return { ok: true };
    case 'set_fiscal_config':
      return write(() => {
        const { workspaceId: _, ...rest } = input;
        profile = { ...profile, ...rest } as Profile;
      });
    case 'vat_configure':
      profile = { ...profile, vatMethod: input.method as string, vatAccounting: input.timing as string };
      return { ok: true };
    case 'prefs_list':
      return { ok: true, prefs: [{ key: 'setup.profile_saving', value: saving, default: 'at_once', isDefault: saving === 'at_once', stale: false, scope: 'person', schema: { type: 'enum', values: ['at_once', 'button'] }, area: { id: 'setup', label: { en: 'Company', 'de-CH': 'Firma' } }, label: { en: 'x', 'de-CH': 'x' }, description: { en: 'x', 'de-CH': 'x' }, valueLabels: null }] };
    case 'vat_seed_defaults':
      return { ok: true };
    default:
      return { ok: false, error: 'unknown_action' };
  }
}

/** Holds the answer of a write back. */
let hold: Promise<void> | null = null;
let holds = 'update_company_profile';
let where = '';
let setCompany: (id: string) => void = () => {};
function Where() {
  setCompany = useWorkspace().setWorkspaceId;
  const at = useLocation();
  where = at.pathname + at.search;
  return null;
}

/** `capabilities`: what this person may do; null opens the page without asking. */
let tree: (page: boolean) => ReactElement = () => <></>;
let opened: string[] = [];
function open(path = '/setup', capabilities: readonly string[] | null = null) {
  const client = new TillClient(async (verb, input) => {
    calls.push({ verb, input });
    if (hold !== null && verb === holds) {
      // A read tells what stood there when it began.
      const read = verb === 'get_company_profile' ? engine(verb, input) : null;
      await hold;
      if (read !== null) return { status: 200, body: read } as RestResponse;
    }
    const body = verb === 'whoami' ? { ok: true, actor: 'u1', capabilities } : engine(verb, input);
    return { status: body.ok ? 200 : 422, body } as RestResponse;
  });
  tree = (there) => {
    const inner = (
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="*" element={there ? <ProfilePage /> : <p>Andere Seite</p>} />
        </Routes>
      </MemoryRouter>
    );
    const page = saving === null ? inner : <PrefsProvider>{inner}</PrefsProvider>;
    return (
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">{capabilities === null ? page : <CapabilitiesProvider>{page}</CapabilitiesProvider>}</WorkspaceProvider>
          <AddressWaits onOpen={(to) => opened.push(to)} />
        </I18nProvider>
      </TillClientProvider>
    );
  };
  return render(tree(true));
}

/** A field by its name: typed text, or one that offers a list while it is typed in. */
const fieldOf = async (name: string) => {
  await screen.findByRole('tab', { name: 'Profil' });
  return waitFor(() => screen.queryByRole('textbox', { name }) ?? screen.getByRole('combobox', { name }));
};

const line = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}: `) });
const openLine = async (name: string) => {
  await screen.findByRole('rowheader', { name });
  if (line(name).getAttribute('aria-expanded') !== 'true') await userEvent.click(line(name));
};
const stateOf = (name: string) => within(screen.getByRole('rowheader', { name }).closest('tr') as HTMLElement).getAllByRole('cell')[1]?.textContent;
/** Types a value and leaves the field. */
const put = async (label: string, value: string) => {
  const field = await fieldOf(label);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
  // The write goes through a queue: let it run, so what it answers is on the page.
  await act(async () => {});
};

/** Somebody goes on from the address to another field. */
const goOn = async () => {
  await userEvent.click(await screen.findByRole('combobox', { name: 'Zahlungsfrist' }));
  await act(async () => {});
};
/** A button that appeared by itself answers once it has stood for a moment. */
const settled = () => act(() => new Promise((done) => setTimeout(done, 650)));
const press = async (name: string) => {
  await settled();
  await userEvent.click(screen.getByRole('button', { name }));
  await act(async () => {});
};
const sent = () => calls.filter((c) => c.verb === 'set_creditor_profile').map(({ input: { workspaceId, address, seen } }) => [workspaceId, address, seen]);

beforeEach(() => {
  profile = { ...(fixture.profile as unknown as Profile), creditorName: fixture.profile.name, creditorIban: 'CH4431999123000889012' };
  biller = null;
  changes = [];
  calls = [];
  version = 1;
  opened = [];
  answers = {};
  followSetting = true;
  hold = null;
  holds = 'update_company_profile';
  saving = null;
  resetPrefsModuleForTests();
});

describe('the lines', () => {
  it('names who sees the company, what each shows and whether it is ready; the first one is open', async () => {
    const { container } = open();
    expect(await screen.findByRole('textbox', { name: 'Firmenname' })).toHaveValue('Muster Grafik');
    expect(screen.getAllByRole('rowheader').map((h) => h.textContent)).toEqual(['Rechnung, Offerte, Mahnung', 'QR-Zahlteil', 'eBill', 'MWST-Abrechnung', 'E-Mail', 'Bestellung, Kassenbeleg', 'Nur in den Büchern']);
    expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('bereit');
    expect(stateOf('eBill')).toBe('nicht eingerichtet');
    expect(stateOf('Nur in den Büchern')).toBe('intern');
    expect(line('Rechnung, Offerte, Mahnung')).toHaveAttribute('aria-expanded', 'true');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a gap opens its own line, and the chip in the head goes to the field that closes it', async () => {
    profile = { ...profile, creditorIban: null };
    open();
    const chip = await screen.findByRole('button', { name: 'IBAN fehlt' });
    expect(line('QR-Zahlteil')).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(line('QR-Zahlteil'));
    await userEvent.click(chip);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'IBAN' })).toHaveFocus());
  });

  it('a biller id without a connector is not called ready', async () => {
    biller = '41100000000012345';
    open();
    await openLine('eBill');
    expect(stateOf('eBill')).toBe('ohne Übermittlung');
    expect(screen.getByRole('link', { name: /Netzwerkpartner/ })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('the documents show the name on invoices once it is one of its own', async () => {
    profile = { ...profile, creditorName: 'Muster Laden' };
    open();
    expect(await screen.findByRole('textbox', { name: 'Name auf Rechnung' })).toHaveValue('Muster Laden');
    await userEvent.click(screen.getByRole('button', { name: 'wie Firmenname' }));
    await waitFor(() => expect(written()).toEqual([['update_company_profile', { invoiceName: 'same' }]]));
    expect(profile.creditorName).toBe('Muster Grafik');
  });

  it('own fields stand with the facts of the books', async () => {
    profile = { ...profile, customFields: [
      { key: 'branche', type: 'text', labelI18n: { 'de-CH': 'Branche', en: 'Trade' }, value: 'Druck' },
      { key: 'fair', type: 'bool', labelI18n: { 'de-CH': 'Fair zertifiziert' }, value: true },
      { key: 'einlage', type: 'money', labelI18n: { 'de-CH': 'Kaution' }, value: 250000 },
      { key: 'seit', type: 'date', labelI18n: { 'de-CH': 'Mitglied seit' }, value: '2026-03-01' },
    ] } as Profile;
    open();
    await openLine('Nur in den Büchern');
    expect(screen.getByText('Branche')).toBeInTheDocument();
    expect(screen.getByText('Druck')).toBeInTheDocument();
    expect(screen.getByText('Fair zertifiziert').nextSibling).toHaveTextContent('Ja');
    expect(screen.getByText('Kaution').nextSibling).toHaveTextContent("CHF 2'500.00");
    expect(screen.getByText('Mitglied seit').nextSibling).toHaveTextContent('01.03.2026');
  });
});

describe('storing on leaving a field', () => {
  it('writes that one value and says so', async () => {
    open();
    await put('Firmenname', '  Muster Grafik AG ');
    expect(await screen.findByText('Firmenname gespeichert, gilt ab dem nächsten Beleg')).toBeInTheDocument();
    expect(written()).toEqual([['update_company_profile', { name: 'Muster Grafik AG' }]]);
    expect(profile.creditorName).toBe('Muster Grafik AG');
  });

  it('an unchanged value writes nothing, and Escape puts back what is stored', async () => {
    open();
    await put('Firmenname', 'Muster Grafik ');
    const street = screen.getByRole('textbox', { name: 'Strasse' });
    fireEvent.change(street, { target: { value: 'Anderswo' } });
    fireEvent.keyDown(street, { key: 'Escape' });
    expect(street).toHaveValue('Bahnhofstrasse');
    fireEvent.blur(street);
    await act(async () => {});
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Firmenname' })).toHaveValue('Muster Grafik'));
    expect(written()).toEqual([]);
  });

  it('A00 §12: the terms say how their days are counted, plain days replace it, and cleared days take it along', async () => {
    profile = { ...profile, defaultPaymentTermsDays: 30, defaultPaymentTermsRule: 'month_end_days' };
    open();
    const field = await fieldOf('Zahlungsfrist');
    expect(field).toHaveValue('30 Tage ab Monatsende');
    await put('Zahlungsfrist', '10');
    await waitFor(() => expect(written()).toEqual([['update_company_profile', { defaultPaymentTermsDays: 10, defaultPaymentTermsRule: 'days' }]]));
    await waitFor(() => expect(field).toHaveValue('10 Tage'));
    await userEvent.clear(field);
    await userEvent.type(field, '10');
    await userEvent.click(await screen.findByRole('option', { name: /dann Monatsende/ }));
    await waitFor(() => expect(written()[1]).toEqual(['update_company_profile', { defaultPaymentTermsDays: 10, defaultPaymentTermsRule: 'days_month_end' }]));
    await put('Zahlungsfrist', '');
    await waitFor(() => expect(written()[2]).toEqual(['update_company_profile', { defaultPaymentTermsDays: null }]));
  });

  it('A00 §12: a refused term offers the way back in words, and the list of changes says the rule', async () => {
    profile = { ...profile, defaultPaymentTermsDays: 30, defaultPaymentTermsRule: 'month_end_days' };
    changes = [{ id: 'c1', act: 'c1', field: 'defaultPaymentTermsDays', before: '30', after: '30 month_end_days', actor: 'studio', proposedBy: null, at: '2026-12-02T09:00:00.000Z' }];
    open();
    await put('Zahlungsfrist', '400');
    expect(await screen.findByRole('button', { name: 'Zurück zu 30 Tage ab Monatsende' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /^Änderungen/ }));
    const row = (await screen.findByRole('rowheader', { name: /Zahlungsfrist/ })).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('30 Tage');
    expect(row).toHaveTextContent('30 Tage ab Monatsende');
    expect(written()).toEqual([]);
  });

  it('a UID takes the VAT number that follows it along', async () => {
    open();
    await put('UID', 'che 999 999 996');
    await screen.findByText(/^UID gespeichert/);
    expect(written()).toEqual([['update_company_profile', { uid: 'CHE-999.999.996', vatNumber: 'follow' }]]);
    expect(profile.mwstNo).toBe('CHE-999.999.996 MWST');
  });

  it('a VAT number of its own stays when the UID changes', async () => {
    profile = { ...profile, mwstNo: 'CHE-999.999.996 MWST' };
    open();
    await put('UID', 'CHE-116.281.271');
    await screen.findByText(/^UID gespeichert/);
    expect([profile.uid, profile.mwstNo]).toEqual(['CHE-116.281.271', 'CHE-999.999.996 MWST']);
  });

  it('what is cleared is cleared: IBAN and payment term', async () => {
    open();
    await put('Zahlungsfrist', '');
    await waitFor(() => expect(written()).toEqual([['update_company_profile', { defaultPaymentTermsDays: null }]]));
    await openLine('QR-Zahlteil');
    await put('IBAN', '');
    await waitFor(() => expect(written()[1]).toEqual(['set_creditor_profile', { removeIban: true }]));
    await waitFor(() => expect(stateOf('QR-Zahlteil')).toBe('IBAN fehlt'));
  });

  it('an ordinary IBAN is stored as well as a QR-IBAN', async () => {
    open();
    await openLine('QR-Zahlteil');
    expect(screen.getByText('QR-IBAN')).toBeInTheDocument();
    await put('IBAN', 'ch93 0076 2011 6238 5295 7');
    await waitFor(() => expect(written()).toEqual([['set_creditor_profile', { iban: 'CH9300762011623852957' }]]));
    await waitFor(() => expect(screen.queryByText('QR-IBAN')).toBeNull());
  });

  it('the address is stored as one, once somebody goes on from it; what is missing is named', async () => {
    profile = { ...profile, creditorAddress: null };
    open();
    await put('Strasse', 'Musterweg');
    expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('nicht gespeichert');
    expect(screen.queryByText(/es fehlt/)).toBeNull();
    await goOn();
    expect(await screen.findByText('Noch nicht gespeichert, es fehlt: PLZ, Ort')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ort' })).toHaveAttribute('aria-invalid', 'true');
    await put('Nr.', '3');
    // «PLZ Ort» typed into the first field fills both.
    await userEvent.type(screen.getByRole('textbox', { name: 'PLZ' }), '8000 Musterwil');
    expect(written()).toEqual([]);
    await goOn();
    await waitFor(() => expect(written()).toEqual([['set_creditor_profile', { address: { street: 'Musterweg', buildingNo: '3', zip: '8000', town: 'Musterwil', country: 'CH' }, seen: 'v1' }]]));
    expect(await screen.findByText('Adresse gespeichert: Musterweg 3, 8000 Musterwil, Schweiz, gilt ab dem nächsten Beleg')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'PLZ' })).toHaveValue('8000');
    await waitFor(() => expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('bereit'));
  });

  it('a company without a house number: the address is stored, and no line calls it incomplete', async () => {
    profile = { ...profile, creditorAddress: null };
    open();
    await put('Strasse', 'Dorfplatz');
    await put('PLZ', '8000');
    await put('Ort', 'Musterwil');
    await goOn();
    expect(await screen.findByText('Adresse gespeichert: Dorfplatz, 8000 Musterwil, Schweiz, gilt ab dem nächsten Beleg')).toBeInTheDocument();
    expect(written()).toHaveLength(1);
    await waitFor(() => expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('bereit'));
  });

  it('from one part of the address to the next, into the list of countries and onto an empty spot is no going on', async () => {
    open();
    await openLine('QR-Zahlteil');
    await userEvent.type(await screen.findByRole('textbox', { name: 'Strasse' }), 'x');
    await userEvent.click(screen.getByRole('textbox', { name: 'Ort' }));
    await userEvent.click(document.body);
    await userEvent.click(screen.getByRole('combobox', { name: 'Land' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Liechtenstein' }));
    await act(async () => {});
    expect(written()).toEqual([]);
    await userEvent.click(line('E-Mail'));
    await waitFor(() => expect(profile.creditorAddress?.country).toBe('LI'));
    expect(sent()).toHaveLength(1);
  });

  it('Enter in the address stores it, «8004 Zürich» included; what stands there already is not sent', async () => {
    open();
    const zip = await screen.findByRole('textbox', { name: 'PLZ' });
    await userEvent.clear(zip);
    await userEvent.type(zip, '8004 Zürich{Enter}');
    await waitFor(() => expect([profile.creditorAddress?.zip, profile.creditorAddress?.town]).toEqual(['8004', 'Zürich']));
    const street = profile.creditorAddress?.street ?? '';
    await put('Strasse', 'Seegasse');
    await put('Strasse', street);
    await goOn();
    expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('bereit');
    await userEvent.type(screen.getByRole('textbox', { name: 'Strasse' }), '{Enter}');
    expect(sent()).toHaveLength(1);
  });

  it('an address that waits holds up no other field, and is said on every line that shows it, also closed', async () => {
    open();
    await put('Ort', '');
    await openLine('QR-Zahlteil');
    expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('nicht gespeichert');
    expect(stateOf('QR-Zahlteil')).toBe('nicht gespeichert');
    expect(stateOf('MWST-Abrechnung')).not.toBe('nicht gespeichert');
    expect(screen.getByRole('textbox', { name: 'Ort' })).toHaveValue('');
    expect(screen.getByText('Noch nicht gespeichert, es fehlt: Ort')).toBeInTheDocument();
    await openLine('Rechnung, Offerte, Mahnung');
    await put('Zahlungsfrist', '45');
    await waitFor(() => expect(written()).toEqual([['update_company_profile', { defaultPaymentTermsDays: 45, defaultPaymentTermsRule: 'days' }]]));
    expect(screen.getByRole('textbox', { name: 'Ort' })).toHaveValue('');
    await put('Ort', 'Musterstadt');
    await goOn();
    await waitFor(() => expect(profile.creditorAddress?.town).toBe('Musterstadt'));
  });

  it('a filter on «Stand» goes by what is stored: the line somebody types in stays, with its focus', async () => {
    open();
    await openLine('QR-Zahlteil');
    await userEvent.click(screen.getByRole('columnheader', { name: /Stand/ }).querySelector('.hf-funnel button') as HTMLElement);
    await userEvent.type(await waitFor(() => document.querySelector('.hf-menu input:not([type=checkbox])') as HTMLInputElement), stateOf('QR-Zahlteil') as string);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: 'E-Mail' }) === null || stateOf('E-Mail') === stateOf('QR-Zahlteil')).toBe(true));
    const street = screen.getByRole('textbox', { name: 'Strasse' });
    await userEvent.type(street, 'Seegasse');
    expect(street).toBeInTheDocument();
    expect(street).toHaveFocus();
    expect((street as HTMLInputElement).value).toMatch(/Seegasse$/);
    expect(stateOf('QR-Zahlteil')).toBe('nicht gespeichert');
  });

  it('an address the engine refuses stays open with its reason, and «Nochmals» sends it again', async () => {
    open();
    await put('Strasse', 'Seegasse');
    answers.set_creditor_profile = { ok: false, error: 'invalid_address' };
    await goOn();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue('Seegasse');
    await goOn();
    expect(sent()).toHaveLength(1);
    answers = {};
    await press('Nochmals');
    await waitFor(() => expect(profile.creditorAddress?.street).toBe('Seegasse'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a line a filter brought up stays while its address waits, also when what it lacked is stored', async () => {
    profile = { ...profile, creditorIban: null };
    open();
    await openLine('QR-Zahlteil');
    await userEvent.click(screen.getByRole('columnheader', { name: /Stand/ }).querySelector('.hf-funnel button') as HTMLElement);
    await userEvent.type(await waitFor(() => document.querySelector('.hf-menu input:not([type=checkbox])') as HTMLInputElement), 'IBAN fehlt');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: 'E-Mail' })).toBeNull());
    await put('Nr.', '');
    await put('IBAN', 'CH4431999123000889012');
    await waitFor(() => expect(profile.creditorIban).toBe('CH4431999123000889012'));
    await act(async () => {});
    expect(screen.getByRole('textbox', { name: 'Nr.' })).toHaveValue('');
  });

  it('a double press that ends on the way back throws no address away', async () => {
    open();
    const was = ((await screen.findByRole('textbox', { name: 'Strasse' })) as HTMLInputElement).value;
    await put('Strasse', 'Seegasse');
    await put('Ort', '');
    await goOn();
    const back = await screen.findByRole('button', { name: /^Zurück zu / });
    await userEvent.dblClick(back);
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue('Seegasse');
    await press(back.textContent as string);
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue(was);
  });

  it('a press on the words of a line is going on too', async () => {
    open();
    await put('Nr.', '12');
    await userEvent.click(screen.getByRole('rowheader', { name: 'QR-Zahlteil' }));
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
  });

  it('leaving by Tab stores it as well', async () => {
    open();
    const town = await screen.findByRole('textbox', { name: 'Ort' });
    await userEvent.clear(town);
    await userEvent.type(town, 'Musterstadt');
    await userEvent.tab();
    await waitFor(() => expect(profile.creditorAddress?.town).toBe('Musterstadt'));
  });

  it('a country abroad stands in every line that stores it, and the message names it', async () => {
    profile = { ...profile, creditorAddress: { street: 'Musterweg', buildingNo: '3', zip: '10115', town: 'Berlin', country: 'DE' } };
    open();
    await openLine('Rechnung, Offerte, Mahnung');
    expect(await screen.findByRole('combobox', { name: 'Land' })).toHaveTextContent('Deutschland');
    await put('Nr.', '12');
    await goOn();
    expect(await screen.findByText(/^Adresse gespeichert: Musterweg 12, 10115 Berlin, Deutschland/)).toBeInTheDocument();
  });

  it('a Swiss postcode has four digits, and a town somebody typed is never replaced', async () => {
    open();
    await put('Ort', 'Bern');
    await put('PLZ', '8004 Zürich');
    await goOn();
    expect(await screen.findByText('PLZ: Vier Ziffern, z. B. 8004')).toBeInTheDocument();
    expect(sent()).toEqual([]);
    expect(screen.getByRole('textbox', { name: 'Ort' })).toHaveValue('Bern');
  });

  it('Escape puts the whole address back', async () => {
    open();
    const street = await screen.findByRole('textbox', { name: 'Strasse' });
    const before = (street as HTMLInputElement).value;
    await put('Ort', 'Anderswo');
    await userEvent.type(street, 'x{Escape}');
    expect(street).toHaveValue(before);
    expect(screen.getByRole('textbox', { name: 'Ort' })).toHaveValue(profile.creditorAddress?.town);
    await goOn();
    expect(written()).toEqual([]);
  });
});

describe('two people at once', () => {
  const bern = { street: 'Bundesgasse', buildingNo: '10', zip: '3011', town: 'Bern', country: 'CH' };
  const other = { street: 'Hafenweg', buildingNo: '1', zip: '4057', town: 'Basel', country: 'CH' };
  const moved = 'Firmenadresse inzwischen geändert, vom Agenten am 02.12.2026, 10:00';
  const now = (address: typeof bern) => {
    version += 1;
    write(() => (profile = { ...profile, creditorAddress: address }));
  };
  const typedOne = async () => {
    await put('Nr.', '12');
    return { ...(profile.creditorAddress as typeof bern), buildingNo: '12' };
  };

  it('an address somebody else changed since is shown whole beside the one typed; «Deine nehmen» stores mine', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Nr.' });
    const mine = await typedOne();
    now(bern);
    await goOn();
    expect(await screen.findByText(moved)).toBeInTheDocument();
    expect(screen.getByText('Bundesgasse 10, 3011 Bern, Schweiz')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue(mine.street);
    expect(profile.creditorAddress).toEqual(bern);
    await press('Deine nehmen');
    await waitFor(() => expect(profile.creditorAddress).toEqual(mine));
    expect(sent().map(([, , seen]) => seen)).toEqual(['v1', 'v2']);
    expect(screen.queryByText(moved)).toBeNull();
    // The next change is one of its own and meets no question.
    await put('Nr.', '14');
    await goOn();
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('14'));
  });

  it('«Gespeicherte lassen» takes theirs, and nothing is sent', async () => {
    open();
    await typedOne();
    now(bern);
    await goOn();
    await screen.findByText(moved);
    await press('Gespeicherte lassen');
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue('Bundesgasse');
    expect(screen.queryByText(moved)).toBeNull();
    await goOn();
    expect(sent()).toHaveLength(1);
    expect(profile.creditorAddress).toEqual(bern);
  });

  it('«Adresse gespeichert» goes as soon as the next address waits', async () => {
    open();
    await put('Nr.', '9');
    await goOn();
    expect(await screen.findByText(/^Adresse gespeichert/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Nr.' }), { target: { value: '10' } });
    expect(screen.queryByText(/^Adresse gespeichert/)).toBeNull();
  });

  it('a second change by somebody else is asked about again', async () => {
    open();
    const mine = await typedOne();
    now(bern);
    await goOn();
    await screen.findByText(moved);
    now(other);
    await press('Deine nehmen');
    expect(await screen.findByText('Hafenweg 1, 4057 Basel, Schweiz')).toBeInTheDocument();
    expect(profile.creditorAddress).toEqual(other);
    await press('Deine nehmen');
    await waitFor(() => expect(profile.creditorAddress).toEqual(mine));
  });

  it('the page read again in between changes nothing under the fingers and hides nothing', async () => {
    open();
    const mine = await typedOne();
    now(bern);
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await put('Zahlungsfrist', '45');
    await waitFor(() => expect(calls.filter((c) => c.verb === 'get_company_profile').length).toBeGreaterThan(1));
    expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue(mine.street);
    await goOn();
    expect(await screen.findByText(moved)).toBeInTheDocument();
    expect(profile.creditorAddress).toEqual(bern);
  });

  it('an address that already stands on the page when the change begins is no surprise', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Nr.' });
    now(bern);
    await put('Zahlungsfrist', '45');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue('Bundesgasse'));
    await put('Nr.', '12');
    await goOn();
    await waitFor(() => expect(profile.creditorAddress).toEqual({ ...bern, buildingNo: '12' }));
  });

  it('a press that was on its way when the buttons appeared, and a held key, choose nothing', async () => {
    open();
    await typedOne();
    now(bern);
    await goOn();
    await screen.findByText(moved);
    const button = screen.getByRole('button', { name: 'Deine nehmen' });
    expect(button).not.toHaveFocus();
    await userEvent.click(button);
    fireEvent.pointerDown(button);
    await settled();
    fireEvent.click(button, { detail: 1 });
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
    await act(async () => {});
    expect(sent()).toHaveLength(1);
    expect(screen.getByText(moved)).toBeInTheDocument();
    // A screen reader clicks without a press.
    fireEvent.click(button, { detail: 0 });
    await waitFor(() => expect(sent()).toHaveLength(2));
  });

  it('typed back to what stood there, the page shows what stands in the books now', async () => {
    open();
    const number = profile.creditorAddress?.buildingNo ?? '';
    await typedOne();
    await put('Nr.', number);
    now(bern);
    await goOn();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Strasse' })).toHaveValue('Bundesgasse'));
    expect(sent()).toEqual([]);
  });

  it('a read that began before the address was stored does not bring the old one back', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Nr.' });
    let release = () => {};
    holds = 'get_company_profile';
    hold = new Promise<void>((done) => (release = done));
    await put('Zahlungsfrist', '45');
    await typedOne();
    await goOn();
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
    await act(async () => release());
    expect(screen.getByRole('textbox', { name: 'Nr.' })).toHaveValue('12');
  });

  it('an address that waits is said at the foot when its line is closed, and not while it is on its way', async () => {
    let release = () => {};
    holds = 'set_creditor_profile';
    hold = new Promise<void>((done) => (release = done));
    open();
    await typedOne();
    now(bern);
    await openLine('E-Mail');
    expect(sent()).toHaveLength(1);
    expect(screen.queryByText(/^Adresse von/)).toBeNull();
    await act(async () => release());
    expect(await screen.findByText(/^Adresse von/)).toBeInTheDocument();
    await openLine('QR-Zahlteil');
    expect(screen.queryByText(/^Adresse von/)).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: /Änderungen/ }));
    expect(await screen.findByText(/^Adresse von/)).toBeInTheDocument();
  });

  it('an address stored after another company was opened says nothing there', async () => {
    let release = () => {};
    holds = 'set_creditor_profile';
    hold = new Promise<void>((done) => (release = done));
    open();
    await typedOne();
    await act(async () => setCompany('ws_two'));
    await act(async () => release());
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
    await act(async () => {});
    expect(screen.queryByText(/^Adresse gespeichert/)).toBeNull();
  });

  it('the refusal stands in every line that shows the address', async () => {
    open();
    await typedOne();
    now(bern);
    await openLine('QR-Zahlteil');
    expect(await screen.findByText(moved)).toBeInTheDocument();
    await openLine('Rechnung, Offerte, Mahnung');
    expect(screen.getByText(moved)).toBeInTheDocument();
  });

  it('no answer is said as that; «Nochmals» sends the same and what was stored after all is no conflict', async () => {
    open();
    const mine = await typedOne();
    answers.set_creditor_profile = { ok: false, error: 'transport_error' };
    await goOn();
    expect(await screen.findByText('Keine Antwort: vielleicht gespeichert, vielleicht nicht')).toBeInTheDocument();
    answers = {};
    now(mine);
    await press('Nochmals');
    await waitFor(() => expect(screen.queryByText(/^Keine Antwort/)).toBeNull());
    expect(profile.creditorAddress).toEqual(mine);
    expect(screen.queryByText(moved)).toBeNull();
  });

  it.each(['store_busy', 'unexpected_error', 'transport_error'])('%s is no answer: it may be stored', async (error) => {
    answers = { set_creditor_profile: { ok: false, error } };
    open();
    await typedOne();
    await goOn();
    expect(await screen.findByText('Keine Antwort: vielleicht gespeichert, vielleicht nicht')).toBeInTheDocument();
  });

  it('«Nochmals» ends with what stands in the fields, and only that is named', async () => {
    answers = { set_creditor_profile: { ok: false, error: 'transport_error' } };
    open();
    await put('Strasse', 'Tippfehlergasse');
    await goOn();
    await put('Strasse', 'Richtiggasse');
    answers = {};
    await press('Nochmals');
    await waitFor(() => expect(profile.creditorAddress?.street).toBe('Richtiggasse'));
    expect(await screen.findByText(/^Adresse gespeichert: Richtiggasse/)).toBeInTheDocument();
    expect(screen.queryByText(/Tippfehlergasse/)).toBeNull();
    expect(screen.queryByText('nicht gespeichert')).toBeNull();
  });

  it('while the address is on its way nothing else goes, and what is typed meanwhile follows it', async () => {
    let release = () => {};
    holds = 'set_creditor_profile';
    hold = new Promise<void>((done) => (release = done));
    open();
    await put('Strasse', 'Seegasse');
    await goOn();
    await put('Nr.', '9');
    await goOn();
    expect(sent()).toHaveLength(1);
    await act(async () => release());
    await waitFor(() => expect(profile.creditorAddress).toMatchObject({ street: 'Seegasse', buildingNo: '9' }));
    expect(sent().map(([, , seen]) => seen)).toEqual(['v1', 'v2']);
  });

  it('an address goes to the company it was typed for, also when another one is opened at once', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Nr.' });
    await typedOne();
    now(bern);
    await act(async () => setCompany('ws_two'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Nr.' })).toHaveValue('10'));
    expect(sent().map(([company]) => company)).toEqual(['ws_test']);
    expect(screen.queryByText(moved)).toBeNull();
    // It waits, and is said, with the way to it.
    expect(screen.getByRole('alert')).toHaveTextContent(`Adresse von ${fixture.profile.name} nicht gespeichert`);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(opened).toEqual(['/w/ws_test/setup?address=1']);
    await act(async () => setCompany('ws_test'));
    expect(await screen.findByText(moved)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Öffnen' })).toBeNull();
  });

  it('a page that closes finishes the address, and the window asks before it closes on one that waits', async () => {
    const page = open();
    await typedOne();
    const ask = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(ask()).toBe(true);
    page.rerender(tree(false));
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
    expect(ask()).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a VAT number of its own, then at once a UID: the number stays its own', async () => {
    open();
    const number = await screen.findByRole('textbox', { name: 'MWST-Nummer' });
    const uid = screen.getByRole('textbox', { name: 'UID' });
    fireEvent.change(number, { target: { value: 'CHE-999.999.996 VAT' } });
    fireEvent.blur(number);
    fireEvent.change(uid, { target: { value: 'CHE-116.281.271' } });
    fireEvent.blur(uid);
    await waitFor(() => expect(profile.uid).toBe('CHE-116.281.271'));
    expect(profile.mwstNo).toBe('CHE-999.999.996 MWST');
  });

  it('an answer for the company that was open says nothing in the next one, and what was typed stays behind', async () => {
    let release = () => {};
    hold = new Promise<void>((done) => (release = done));
    open();
    const terms = await screen.findByRole('combobox', { name: 'Zahlungsfrist' });
    fireEvent.change(terms, { target: { value: '45' } });
    fireEvent.blur(terms);
    await waitFor(() => expect(written()).toHaveLength(1));
    await act(async () => setCompany('ws_two'));
    await act(async () => release());
    await waitFor(() => expect(calls.filter((c) => c.input.workspaceId === 'ws_two' && c.verb === 'get_company_profile').length).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.queryByText(/gespeichert/)).toBeNull();
    expect(calls.filter((c) => c.verb === 'update_company_profile').map((c) => c.input.workspaceId)).toEqual(['ws_test']);
  });
});

describe('the name on invoices with the setting off', () => {
  it('is a field of its own that follows nothing, and a rename promises the invoices nothing', async () => {
    followSetting = false;
    open();
    expect(await screen.findByRole('textbox', { name: 'Name auf Rechnung' })).toHaveValue('Muster Grafik');
    expect(screen.queryByRole('img', { name: /Folgt dem Firmennamen/ })).toBeNull();
    await openLine('MWST-Abrechnung');
    await put('Firmenname', 'Muster Holding AG');
    expect(await screen.findByText('Firmenname gespeichert')).toBeInTheDocument();
    expect(profile.creditorName).toBe('Muster Grafik');
  });
});

describe('one «Speichern» for all', () => {
  const type = async (label: string, value: string) => {
    const field = await fieldOf(label);
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  const save = (count: number) => screen.findByRole('button', { name: `Speichern (${count})` });
  beforeEach(() => {
    saving = 'button';
  });

  it('stores nothing before the button, then everything', async () => {
    open();
    await screen.findByRole('button', { name: 'Speichern' });
    await type('Firmenname', 'Beta Holding AG');
    await type('UID', 'CHE-116.281.271');
    await type('Zahlungsfrist', '14');
    expect(written()).toEqual([]);
    await userEvent.click(await save(3));
    await screen.findByText('3 Angaben gespeichert');
    expect([profile.name, profile.creditorName, profile.uid, profile.mwstNo, profile.defaultPaymentTermsDays]).toEqual(['Beta Holding AG', 'Beta Holding AG', 'CHE-116.281.271', 'CHE-116.281.271 MWST', 14]);
  });

  it('a name on invoices typed beside a new company name is what the invoices get, whichever was typed first', async () => {
    profile = { ...profile, creditorName: 'Muster Laden' };
    open();
    await type('Name auf Rechnung', 'Muster Grafik');
    await openLine('MWST-Abrechnung');
    await type('Firmenname', 'Beta AG');
    await userEvent.click(await save(2));
    await screen.findByText('2 Angaben gespeichert');
    expect([profile.name, profile.creditorName]).toEqual(['Beta AG', 'Muster Grafik']);
  });

  it.each([true, false])('«wie UID» and «wie Firmenname» hold while the other value is typed key by key (setting %s)', async (on) => {
    followSetting = on;
    profile = { ...profile, mwstNo: 'CHE-999.999.996 MWST', creditorName: 'Muster Laden' };
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'wie UID' }));
    await userEvent.click(screen.getByRole('button', { name: 'wie Firmenname' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'UID' }), '{Control>}a{/Control}CHE-116.281.271');
    await openLine('MWST-Abrechnung');
    await userEvent.type(screen.getByRole('textbox', { name: 'Firmenname' }), ' AG');
    expect(screen.getByRole('textbox', { name: 'MWST-Nummer' })).toHaveValue('CHE-116.281.271 MWST');
    await userEvent.click(await save(4));
    await screen.findByText('2 Angaben gespeichert');
    expect([profile.uid, profile.mwstNo, profile.name, profile.creditorName]).toEqual(['CHE-116.281.271', 'CHE-116.281.271 MWST', 'Muster Grafik AG', 'Muster Grafik AG']);
  });

  it('«wie UID» waits on when the UID itself is refused: no number is stored after the old one', async () => {
    saving = 'button';
    profile = { ...profile, uid: 'CHE-123.456.788', mwstNo: 'CHE-999.999.996 MWST' };
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'wie UID' }));
    await put('UID', 'CHE-1');
    await userEvent.click(screen.getByRole('button', { name: /^Speichern \(/ }));
    expect(await screen.findByText('Die UID hat die Form CHE-000.000.000')).toBeInTheDocument();
    expect(written()).toEqual([]);
    expect(profile.mwstNo).toBe('CHE-999.999.996 MWST');
  });

  it('a value typed over «wie UID», or Escape in it, takes the choice back', async () => {
    profile = { ...profile, mwstNo: 'CHE-999.999.996 MWST' };
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'wie UID' }));
    const number = screen.getByRole('textbox', { name: 'MWST-Nummer' });
    await save(1);
    fireEvent.keyDown(number, { key: 'Escape' });
    expect(number).toHaveValue('CHE-999.999.996 MWST');
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'wie UID' }));
    await type('MWST-Nummer', 'CHE-116.281.271 MWST');
    await userEvent.click(await save(1));
    await waitFor(() => expect(profile.mwstNo).toBe('CHE-116.281.271 MWST'));
  });

  it('a VAT number typed beside a new UID is the one stored, and the UID brings none along', async () => {
    open();
    await type('MWST-Nummer', 'CHE-999.999.996');
    await type('UID', 'CHE-116.281.271');
    await userEvent.click(await save(2));
    await screen.findByText('2 Angaben gespeichert');
    expect(written()[0]).toEqual(['update_company_profile', { uid: 'CHE-116.281.271' }]);
    expect(profile.mwstNo).toBe('CHE-999.999.996 MWST');
  });

  it('«wie UID» and «wie Firmenname» take what is typed, also when it is typed on', async () => {
    profile = { ...profile, mwstNo: 'CHE-999.999.996 MWST', creditorName: 'Muster Laden' };
    open();
    await type('UID', 'CHE-116.281.271');
    await userEvent.click(screen.getByRole('button', { name: 'wie UID' }));
    expect(screen.getByRole('textbox', { name: 'MWST-Nummer' })).toHaveValue('CHE-116.281.271 MWST');
    await openLine('MWST-Abrechnung');
    await type('Firmenname', 'Beta AG');
    await openLine('QR-Zahlteil');
    await userEvent.click(screen.getByRole('button', { name: 'wie Firmenname' }));
    await openLine('MWST-Abrechnung');
    await type('Firmenname', 'Beta Holding AG');
    await userEvent.click(await save(4));
    await screen.findByText('2 Angaben gespeichert');
    expect([profile.uid, profile.mwstNo, profile.name, profile.creditorName]).toEqual(['CHE-116.281.271', 'CHE-116.281.271 MWST', 'Beta Holding AG', 'Beta Holding AG']);
  });

  it('what is refused stays open with its reason; the rest is stored', async () => {
    open();
    await type('Zahlungsfrist', '14');
    await type('UID', 'CHE-12');
    await userEvent.click(await save(2));
    expect(await screen.findByText('1 gespeichert, 1 noch offen')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Die UID hat die Form');
    expect([profile.defaultPaymentTermsDays, profile.uid]).toEqual([14, 'CHE-123.456.788']);
    expect(await save(1)).toBeEnabled();
  });

  it('the address waits for the button too, and going on sends nothing', async () => {
    open();
    await put('Nr.', '12');
    await goOn();
    await userEvent.type(screen.getByRole('textbox', { name: 'Nr.' }), '{Enter}');
    expect(sent()).toEqual([]);
    await userEvent.click(await save(1));
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
  });

  it('typed back to what stood there, nothing waits', async () => {
    open();
    const number = profile.creditorAddress?.buildingNo ?? '';
    await type('Nr.', '12');
    await type('Nr.', number);
    expect(screen.getAllByText('nicht gespeichert').length).toBeGreaterThan(0);
    await goOn();
    await waitFor(() => expect(screen.queryByText('nicht gespeichert')).toBeNull());
    expect(sent()).toEqual([]);
  });

  it('the button stores what was corrected, not what was lost before', async () => {
    answers = { set_creditor_profile: { ok: false, error: 'transport_error' } };
    open();
    await type('Strasse', 'Tippfehlergasse');
    await userEvent.click(await save(1));
    await screen.findByText('Keine Antwort: vielleicht gespeichert, vielleicht nicht');
    await type('Strasse', 'Richtiggasse');
    answers = {};
    await userEvent.click(await save(1));
    await waitFor(() => expect(profile.creditorAddress?.street).toBe('Richtiggasse'));
  });

  it('a page that closes sends nothing either, and the address stays', async () => {
    const page = open();
    await put('Nr.', '12');
    page.rerender(tree(false));
    await act(async () => {});
    expect(sent()).toEqual([]);
    page.rerender(tree(true));
    expect(await screen.findByRole('textbox', { name: 'Nr.' })).toHaveValue('12');
  });

  it('an address somebody else changed is said there too; the rest is stored, and the button does not choose', async () => {
    open();
    await put('Nr.', '12');
    const bern = { street: 'Bundesgasse', buildingNo: '10', zip: '3011', town: 'Bern', country: 'CH' };
    version += 1;
    write(() => (profile = { ...profile, creditorAddress: bern }));
    await userEvent.click(await save(1));
    expect(await screen.findByText(/^Firmenadresse inzwischen geändert/)).toBeInTheDocument();
    await type('Zahlungsfrist', '14');
    await userEvent.click(await save(1));
    await waitFor(() => expect(profile.defaultPaymentTermsDays).toBe(14));
    expect(await screen.findByText('Die Adresse ist noch nicht gespeichert')).toBeInTheDocument();
    expect(profile.creditorAddress).toEqual(bern);
    await press('Deine nehmen');
    await waitFor(() => expect(profile.creditorAddress?.buildingNo).toBe('12'));
  });

  it('«8004 Zürich» in the postcode fills both', async () => {
    open();
    await userEvent.type(await screen.findByRole('textbox', { name: 'PLZ' }), '{Control>}a{/Control}8004 Musterwil');
    await userEvent.click(await save(1));
    await waitFor(() => expect(profile.creditorAddress).toMatchObject({ zip: '8004', town: 'Musterwil' }));
  });
});

describe('a refusal', () => {
  it.each([
    ['Firmenname', '', 'Die Firma braucht einen Namen'],
    ['UID', 'CHE-12', 'Die UID hat die Form CHE-000.000.000'],
    ['MWST-Nummer', 'CHE-123', 'Die Nummer hat die Form CHE-000.000.000 MWST'],
    ['Zahlungsfrist', '1.5', 'Tage als Zahl, 0 bis 365'],
  ])('%s «%s» stands at its field, sends nothing and offers the way back', async (label, value, words) => {
    open();
    const field = await fieldOf(label);
    const was = (field as HTMLInputElement).value;
    await put(label, value);
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(field).toHaveValue(value);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(expect.stringContaining(words));
    // A press that was on its way when the way back appeared throws nothing away.
    const back = () => within(screen.getByRole('alert')).getByRole('button', { name: `Zurück zu ${was}` });
    await userEvent.click(back());
    expect(field).toHaveValue(value);
    await settled();
    await userEvent.click(back());
    expect(field).toHaveValue(was);
    expect(written()).toEqual([]);
  });

  it('every code the engine answers for the payment block has words of its own', async () => {
    for (const code of Object.keys(contract.codes)) {
      answers = { set_creditor_profile: { ok: false, error: code } };
      const view = open();
      await openLine('QR-Zahlteil');
      await put('Name auf Rechnung', 'Muster Laden');
      const alert = await screen.findByRole('alert');
      expect(alert.textContent, code).not.toMatch(/company\.|Die Aktion konnte nicht abgeschlossen werden/);
      expect(screen.getByRole('textbox', { name: 'Name auf Rechnung' })).toHaveValue('Muster Laden');
      view.unmount();
    }
  });

  it('is said on every line that shows the field, open or closed, and nowhere else', async () => {
    open();
    await put('UID', 'CHE-12');
    expect(['Rechnung, Offerte, Mahnung', 'MWST-Abrechnung'].map(stateOf)).toEqual(['nicht gespeichert', 'nicht gespeichert']);
    expect(stateOf('QR-Zahlteil')).toBe('bereit');
    await userEvent.click(line('Rechnung, Offerte, Mahnung'));
    expect(stateOf('Rechnung, Offerte, Mahnung')).toBe('nicht gespeichert');
  });

  it('stays with its value and reason when the page is left; every other page names it and leads back to its line', async () => {
    const page = open();
    await openLine('QR-Zahlteil');
    await put('IBAN', 'CH93 0076 2011 6238 5295 8');
    expect(screen.getByRole('alert')).toHaveTextContent('Prüfziffer stimmt nicht');
    const gone = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(gone()).toBe(true);
    page.rerender(tree(false));
    expect(await screen.findByRole('alert')).toHaveTextContent(`IBAN von ${fixture.profile.name} nicht gespeichert`);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(opened).toEqual(['/w/ws_test/setup?field=iban']);
    page.rerender(tree(true));
    const field = await screen.findByRole('textbox', { name: 'IBAN' });
    expect(field).toHaveValue('CH93 0076 2011 6238 5295 8');
    expect(screen.getByRole('alert')).toHaveTextContent('Prüfziffer stimmt nicht');
    await put('IBAN', 'CH4431999123000889012');
    page.rerender(tree(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(gone()).toBe(false);
  });

  it('stays too when the engine refuses only after the page was left, and in the next company nothing is typed', async () => {
    let release = () => {};
    hold = new Promise<void>((done) => (release = done));
    answers = { update_company_profile: { ok: false, error: 'invalid_uid', reason: 'check_digit' } };
    open();
    await put('UID', 'CHE-123.456.878');
    await act(async () => setCompany('ws_two'));
    await act(async () => release());
    expect(await screen.findByText(`UID von ${fixture.profile.name} nicht gespeichert`)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'UID' })).not.toHaveValue('CHE-123.456.878');
    await act(async () => setCompany('ws_test'));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'UID' })).toHaveValue('CHE-123.456.878'));
  });

  it('a newer value typed while the older one is on its way stays, and is stored when it is left', async () => {
    let release = () => {};
    hold = new Promise<void>((done) => (release = done));
    open();
    await put('Firmenname', 'Muster Alt');
    fireEvent.change(screen.getByRole('textbox', { name: 'Firmenname' }), { target: { value: 'Muster Neu' } });
    await act(async () => release());
    await waitFor(() => expect(profile.name).toBe('Muster Alt'));
    expect(screen.getByRole('textbox', { name: 'Firmenname' })).toHaveValue('Muster Neu');
    fireEvent.blur(screen.getByRole('textbox', { name: 'Firmenname' }));
    await waitFor(() => expect(profile.name).toBe('Muster Neu'));
  });

  it('address and IBAN together: the foot names both, and «Öffnen» goes to the line that shows both, the cursor in the first', async () => {
    const page = open();
    await openLine('QR-Zahlteil');
    await put('IBAN', 'CH93 0076 2011 6238 5295 8');
    fireEvent.change(screen.getByRole('textbox', { name: 'PLZ' }), { target: { value: '' } });
    await userEvent.click(screen.getByRole('textbox', { name: 'Name auf Rechnung' }));
    page.rerender(tree(false));
    expect(await screen.findByRole('alert')).toHaveTextContent(`Adresse und IBAN von ${fixture.profile.name} nicht gespeichert`);
    await userEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
    expect(opened).toEqual(['/w/ws_test/setup?address=1&field=iban']);
    cleanup();
    open((opened[0] as string).replace('/w/ws_test', ''));
    await waitFor(() => expect(line('QR-Zahlteil')).toHaveAttribute('aria-expanded', 'true'));
    await waitFor(() => expect(where).toBe('/setup'));
  });

  it('a refused field alone gets the cursor in its line', async () => {
    open('/setup?field=iban');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'IBAN' })).toHaveFocus());
  });

  it('one address stands in one column', async () => {
    open();
    await openLine('QR-Zahlteil');
    const column = (name: string) => screen.getByRole('textbox', { name }).closest('.cprof-fields > div');
    expect(column('Strasse')).toBe(column('PLZ'));
    expect(column('Strasse')).not.toBe(column('IBAN'));
  });

  it('what was only typed goes with its page', async () => {
    const page = open();
    fireEvent.change(await screen.findByRole('textbox', { name: 'UID' }), { target: { value: 'CHE-1' } });
    page.rerender(tree(false));
    page.rerender(tree(true));
    expect(await screen.findByRole('textbox', { name: 'UID' })).toHaveValue(fixture.profile.uid);
  });

  it('takes away the word that this field was stored, not the one about another field', async () => {
    open();
    await put('Zahlungsfrist', '45');
    await screen.findByText(/^Zahlungsfrist gespeichert/);
    await put('UID', 'CHE-12');
    expect(screen.getByText(/^Zahlungsfrist gespeichert/)).toBeInTheDocument();
    await put('Zahlungsfrist', '1.5');
    expect(screen.queryByText(/^Zahlungsfrist gespeichert/)).toBeNull();
  });

  it('a wrong check digit is said as that', async () => {
    answers = { update_company_profile: { ok: false, error: 'invalid_uid', reason: 'check_digit' } };
    open();
    await put('UID', 'CHE-123.456.878');
    expect(await screen.findByRole('alert')).toHaveTextContent('Letzte Ziffer passt nicht');
  });
});

describe('the books', () => {
  it('currency and fiscal year are fields until the first entry, then facts with a lock', async () => {
    const view = open();
    await openLine('Nur in den Büchern');
    await put('Währung', 'eur');
    await waitFor(() => expect(written()).toEqual([['set_fiscal_config', { baseCurrency: 'EUR' }]]));
    view.unmount();
    profile = { ...profile, ledgerLocked: true };
    open();
    await openLine('Nur in den Büchern');
    expect(screen.queryByRole('textbox', { name: 'Währung' })).toBeNull();
    expect(screen.getAllByRole('img', { name: 'Fest seit der ersten Buchung' })).toHaveLength(2);
    expect(screen.getByText('1. Januar')).toBeInTheDocument();
  });

  it('a fiscal year keeps to days the month has', async () => {
    profile = { ...profile, fiscalYearStart: '01-31' };
    open();
    await openLine('Nur in den Büchern');
    await userEvent.click(screen.getByRole('combobox', { name: 'Geschäftsjahresbeginn, Monat' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Februar' }));
    await waitFor(() => expect(written()).toEqual([['set_fiscal_config', { fiscalYearStart: '02-28' }]]));
  });
});

describe('VAT, not set up yet', () => {
  beforeEach(() => {
    profile = { ...profile, vatMethod: null, vatAccounting: null, mwstNo: null } as Profile;
  });

  it('registers nothing until it is set, and «not liable» is the answer it starts with', async () => {
    open();
    await screen.findByRole('button', { name: 'MWST offen' });
    expect(written()).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Festlegen' }));
    await waitFor(() => expect(written()).toEqual([['vat_configure', { method: 'none', timing: 'soll', registered: false, idempotencyKey: 'profile-vat-ws_test-none-soll' }]]));
    expect(await screen.findByText('MWST festgelegt')).toBeInTheDocument();
  });

  it('a seed that fails is tried again alone', async () => {
    open();
    await userEvent.click(await screen.findByRole('combobox', { name: 'MWST-Methode' }));
    await userEvent.click(await screen.findByRole('option', { name: /effektive Methode/ }));
    answers = { vat_seed_defaults: { ok: false, error: 'internal_error' } };
    await userEvent.click(screen.getByRole('button', { name: 'Festlegen' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    answers = {};
    await userEvent.click(screen.getByRole('button', { name: 'Festlegen' }));
    await screen.findByText('MWST festgelegt');
    expect(written().map(([verb]) => verb)).toEqual(['vat_configure', 'vat_seed_defaults', 'vat_seed_defaults']);
  });

  it('the net tax rate is set up on the VAT page, which asks for its rates', async () => {
    open();
    await userEvent.click(await screen.findByRole('combobox', { name: 'MWST-Methode' }));
    await userEvent.click(await screen.findByRole('option', { name: /Saldosteuersatz/ }));
    expect(screen.queryByRole('button', { name: 'Festlegen' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Unter MWST einrichten' })).toHaveAttribute('href', '/vat');
  });
});

describe('who may not', () => {
  it('reads the values as facts, with the reason on the chip', async () => {
    open('/setup', ['read_books']);
    expect(await screen.findByText('Nur lesen')).toBeInTheDocument();
    expect(screen.queryAllByRole('textbox')).toEqual([]);
    expect(screen.getByText('Bahnhofstrasse 1')).toBeInTheDocument();
  });

  it('a refused read says so; a failed one can be asked again', async () => {
    answers = { get_company_profile: { ok: false, error: 'permission_denied' } };
    const view = open();
    await waitFor(() => expect(view.container).toHaveTextContent(/Zugriff|Berechtigung|Recht/));
    view.unmount();
    answers = { get_company_profile: { ok: false, error: 'workspace_not_found' } };
    open();
    const again = await screen.findByRole('button', { name: 'Erneut versuchen' });
    answers = {};
    await userEvent.click(again);
    expect(await screen.findByRole('textbox', { name: 'Firmenname' })).toBeInTheDocument();
  });

  it('a biller id that may not be read is not shown as empty', async () => {
    answers = { get_ebill_config: { ok: false, error: 'permission_denied' } };
    open();
    await openLine('eBill');
    expect(screen.queryByRole('textbox', { name: 'Biller-ID' })).toBeNull();
    expect(screen.getByText('Du darfst die eBill-Angaben nicht lesen')).toBeInTheDocument();
  });
});

describe('companies and changes', () => {
  it('lists every company with what it lacks, filters to those, searches, and opens one', async () => {
    const { container } = open('/setup?tab=companies');
    const rows = await screen.findAllByRole('rowheader');
    expect(rows).toHaveLength(workspacesFixture.workspaces.length);
    const lacking = workspacesFixture.workspaces.filter((w) => w.missing.length > 0 || w.vatMethod === null).length;
    const chip = screen.getByRole('button', { name: new RegExp(`^${lacking} Firm`) });
    await userEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('rowheader')).toHaveLength(lacking);
    await userEvent.click(chip);
    expect(await axe(container)).toHaveNoViolations();
    const other = workspacesFixture.workspaces.find((w) => w.workspaceId !== 'ws_test')!;
    await userEvent.click(screen.getByText(other.name));
    expect(where).toBe(`/w/${other.workspaceId}/setup`);
  });

  it('a company whose profile this person may not read is neither incomplete nor «nicht eingerichtet»', async () => {
    answers['list_workspaces'] = { ok: true, workspaces: workspacesFixture.workspaces.map((w) => ({ ...w, town: null, uid: null, vatMethod: null, missing: null })) };
    open('/setup?tab=companies');
    expect(await screen.findAllByRole('rowheader')).toHaveLength(workspacesFixture.workspaces.length);
    expect(screen.queryByRole('button', { name: /unvollständig/ })).not.toBeInTheDocument();
    expect(screen.queryByText('nicht eingerichtet')).not.toBeInTheDocument();
  });

  it('«Neue Firma» opens the create face', async () => {
    open('/setup?tab=companies');
    await userEvent.click(await screen.findByRole('button', { name: 'Neue Firma' }));
    expect(where).toBe('/setup?new=1');
  });

  it('shows each change with what was, what is, who and when', async () => {
    changes = [
      { id: 'c2', act: 'c2', field: 'defaultPaymentTermsDays', before: '20', after: '30', actor: 'studio', proposedBy: 'agent', at: '2026-12-02T09:00:00.000Z' },
      { id: 'c1', act: 'c1', field: 'legalForm', before: 'gmbh', after: 'einzelfirma', actor: 'studio', proposedBy: null, at: '2026-12-01T09:00:00.000Z' },
    ] as Change[];
    const { container } = open('/setup?tab=changes');
    expect(await screen.findByText('Du, Vorschlag von Agent')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '02.12.2026, 10:00' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '20 Tage' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '30 Tage' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the kind of an account', () => {
  it('the bank numbers from 30000 to 31999 are a QR-IBAN', () => {
    expect(['29999', '30000', '31999', '32000'].map((iid) => isQrIban(`CH44${iid}123000889012`))).toEqual([false, true, true, false]);
  });
});

describe('with little room', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('«Änderungen» can still be asked who changed a field, and «Firmen» says that its word is about VAT', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(700);
    changes = [
      { id: 'c1', field: 'iban', before: null, after: 'CH4431999123000889012', at: '2026-12-10T08:00:00.000Z', actor: 'studio', proposedBy: null },
      { id: 'c2', field: 'name', before: 'Alt', after: 'Neu', at: '2026-12-11T08:00:00.000Z', actor: 'agent', proposedBy: null },
    ] as unknown as Change[];
    open('/setup?tab=changes');
    const table = await screen.findByRole('table', { name: 'Änderungen' });
    expect(within(table).queryByRole('columnheader', { name: /^Vorher/ })).toBeNull();
    expect(within(table).getByRole('button', { name: 'Filter Feld' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'Filter Von' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /^Firmen/ }));
    expect((await screen.findAllByText(/MWST effektiv|MWST nicht eingerichtet|Nicht MWST-pflichtig|MWST Saldosteuersatz/)).length).toBeGreaterThan(0);
    width.mockRestore();
  });
});
