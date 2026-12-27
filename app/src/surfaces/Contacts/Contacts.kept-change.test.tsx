/**
 * A change to a contact, typed and not saved, is there again after another page (kept-changes.md): only what was changed,
 * on top of what the books say by then. The engine here is a small book that compares as `update_contact` does.
 *
 * Invented people in invented towns.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { kept as thisWindow } from '../../lib/keptEntry';
import { keepOnlyOf } from '../../lib/keptStore';
import { personIs } from '../../lib/person';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider, useWorkspace } from '../../app/workspace';
import Contacts from './index';
import { ContactEditor } from './ContactEditor';
import type { Contact } from './model';

type Row = Record<string, unknown> & { id: string };
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, more: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...more } });
const HOME = { street: 'Dorfstrasse', houseNo: '1', zip: '9999', city: 'Musterwil', country: 'CH' };

/** The company picker of the shell, as one button. */
function OtherCompany() {
  const { setWorkspaceId } = useWorkspace();
  return <button onClick={() => setWorkspaceId('ws_other')}>Andere Firma</button>;
}

function book() {
  const rows = new Map<string, Row>([
    ['k1', { id: 'k1', partyRole: 'customer', kind: 'company', name: 'Probst AG', email: 'alt@probst.example', vatNumber: null, defaultCurrency: 'CHF', paymentTermsDays: 30, address: HOME }],
    ['k2', { id: 'k2', partyRole: 'customer', kind: 'company', name: 'Gartenbau Muster', email: null, vatNumber: null, defaultCurrency: 'CHF', paymentTermsDays: null, address: null }],
  ]);
  const world = { rows, merged: new Map<string, string>(), erased: new Set<string>(), writes: [] as Record<string, unknown>[], lost: false, broken: false, refuse: null as string | null, lists: [] as unknown[], slow: new Map<string, Promise<void>>(), asked: null as (() => Promise<void>) | null, noList: null as string | null, saving: Promise.resolve(), arriving: Promise.resolve(), used: new Map<unknown, string>(), astray: false, stray: [] as (() => void)[] };
  const client = new TillClient(async (action, input) => {
    const id = String(input?.contactId ?? '');
    if (action === 'get_contact') await world.slow.get(id);
    if (action === 'get_contact' && world.broken) return { status: 0, body: { ok: false, error: 'transport_error' } };
    if (action === 'list_contacts') world.lists.push(input?.workspaceId);
    if (action === 'list_contacts' && world.noList !== null) return no(world.noList);
    if (action === 'list_contacts') return ok({ contacts: [...rows.values()].filter((r) => !world.merged.has(r.id)) });
    if (action === 'get_company_profile') return ok({ profile: { baseCurrency: 'CHF', defaultPaymentTermsDays: 30 } });
    if (action === 'get_contact') {
      const at = world.merged.get(id) ?? id;
      const row = rows.get(at);
      const now = row === undefined ? row : { ...row };
      await world.asked?.();
      return now === undefined ? no('not_found') : ok({ contact: now, ...(at === id ? {} : { mergedFrom: id }), ...(world.erased.has(at) ? { erased: true } : {}) });
    }
    if (action === 'update_contact') {
      world.writes.push(input as Record<string, unknown>);
      const { patch, expected } = input as { patch: Row; expected: Row };
      const row = rows.get(id) as Row;
      // On its way: later saves may arrive before it.
      const { lost } = world;
      try {
        await world.arriving;
      } catch {
        return { status: 0, body: { ok: false, error: 'transport_error' } };
      }
      // Given up by the browser, and still under way to the books.
      if (world.astray) {
        world.astray = false;
        world.stray.push(() => void client.call('update_contact', input));
        return { status: 0, body: { ok: false, error: 'transport_error' } };
      }
      if (world.refuse !== null) return no(world.refuse, { contactId: id, survivorId: world.merged.get(id) });
      const plain = (v: unknown) => JSON.stringify(typeof v === 'object' && v !== null && Object.values(v).every((part) => (part ?? '') === '') ? null : (v ?? null));
      const same = (a: unknown, b: unknown) => plain(a) === plain(b);
      const { idempotencyKey, attempt } = input as { idempotencyKey: string; attempt: number };
      const args = JSON.stringify([patch, expected, attempt]);
      if (world.used.has(idempotencyKey) && world.used.get(idempotencyKey) !== args) return no('idempotency_key_conflict');
      const changed = Object.keys(expected).filter((f) => !same(row[f], expected[f]) && !same(row[f], patch[f])).map((field) => ({ field, expected: expected[field], now: row[field] ?? null }));
      if (changed.length > 0) return no('value_changed', { changed });
      Object.assign(row, patch);
      world.used.set(idempotencyKey, args);
      await world.saving;
      return lost ? { status: 0, body: { ok: false, error: 'transport_error' } } : ok({ contact: row });
    }
    return no('unknown_action');
  });
  const visit = (prefs = new PrefsStore(null, null, { useCache: false })) =>
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <MemoryRouter>
              <OtherCompany />
              <PrefsProvider store={prefs}>
                <Contacts />
              </PrefsProvider>
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  return { ...world, world, visit, client };
}

async function edit(name: string) {
  const row = (await screen.findByRole('button', { name: `Weitere Aktionen für Kontakt ${name}` }));
  await userEvent.click(row);
  await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
  return screen.findByRole('dialog', { name: 'Kontakt bearbeiten' });
}
const field = (dialog: HTMLElement, label: string) => within(dialog).getByLabelText(label);
const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
const held = () => Object.keys(sessionStorage).filter((k) => k.includes('contacts.edit/'));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  thisWindow.anew();
  personIs('user_1');
});

describe('a change to a contact, left and found again', () => {
  it('is there after another page, marked; only what was changed is sent, and then nothing is held', async () => {
    const { visit, writes, rows } = book();
    visit();
    let dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), ' Holzbau');
    await userEvent.clear(field(dialog, 'E-Mail'));
    cleanup();
    expect(held()).toHaveLength(1);
    expect(Object.keys(localStorage).filter((k) => k.includes('contacts'))).toEqual([]);

    // Somebody else changes another field meanwhile: both stand.
    (rows.get('k1') as Row).paymentTermsDays = 10;
    (rows.get('k1') as Row).defaultCurrency = 'EUR';
    visit();
    await userEvent.click(await screen.findByText('Probst AG'));
    const drawer = await screen.findByRole('dialog', { name: /Probst AG/ });
    expect(await within(drawer).findByText('Nicht gespeichert')).toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('button', { name: 'Bearbeiten' }));
    dialog = await screen.findByRole('dialog', { name: 'Kontakt bearbeiten' });
    expect(field(dialog, 'Name')).toHaveValue('Probst AG Holzbau');
    expect(field(dialog, 'E-Mail')).toHaveValue('');
    expect(field(dialog, 'Zahlungsfrist')).toHaveValue('10 Tage');
    expect(within(dialog).queryByText(/Inzwischen/)).toBeNull();
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ patch: { name: 'Probst AG Holzbau', email: null }, expected: { name: 'Probst AG', email: 'alt@probst.example' } });
    expect(Object.keys(writes[0]!.patch as object).sort()).toEqual(['email', 'name']);
    expect(held()).toEqual([]);
  });

  it('says at the field what somebody else wrote there meanwhile, before anything is sent; «Übernehmen» takes it', async () => {
    const { visit, writes, rows } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    (rows.get('k1') as Row).name = 'Probst Söhne';
    visit();
    const dialog = await edit('Probst Söhne');
    expect(field(dialog, 'Name')).toHaveValue('Probst AG Holzbau');
    expect(within(dialog).getByText(/Inzwischen geändert: Probst Söhne/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Übernehmen: Probst Söhne' }));
    expect(field(dialog, 'Name')).toHaveValue('Probst Söhne');
    expect(field(dialog, 'Name')).toHaveFocus();
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toEqual([]);
    expect(held()).toEqual([]);
  });

  it('refused while open: an address part nobody touched here shows the new value, the typed one stays, and saving again goes', async () => {
    const { visit, writes, rows } = book();
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.clear(field(dialog, 'Strasse'));
    await userEvent.type(field(dialog, 'Strasse'), 'Bachweg');
    (rows.get('k1') as Row).address = { ...HOME, zip: '9998', city: 'Beispielen' };
    await save(dialog);
    expect(await within(dialog).findByText(/Inzwischen geändert: Dorfstrasse 1, 9998 Beispielen/)).toBeInTheDocument();
    expect(field(dialog, 'Strasse')).toHaveValue('Bachweg');
    expect(field(dialog, 'Ort')).toHaveValue('Beispielen');
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toHaveLength(2);
    expect(rows.get('k1')?.address).toMatchObject({ street: 'Bachweg', zip: '9998', city: 'Beispielen' });
    expect(held()).toEqual([]);
  });

  it('a save whose answer was lost: found again, there is nothing left to save and nobody is asked', async () => {
    const { visit, world } = book();
    visit();
    const dialog = await edit('Probst AG');
    world.lost = world.broken = true;
    await userEvent.type(field(dialog, 'Name'), ' Holzbau ');
    await save(dialog);
    await within(dialog).findByRole('alert');
    cleanup();
    world.broken = false;
    visit();
    const again = await edit('Probst AG Holzbau');
    expect(field(again, 'Name')).toHaveValue('Probst AG Holzbau');
    expect(within(again).queryByText(/Schon gespeichert|Inzwischen/)).toBeNull();
    expect(within(again).queryByRole('button', { name: 'Eingaben verwerfen' })).toBeNull();
  });

  it('«Eingaben verwerfen» shows what is saved, «Rückgängig» brings the change back with what it was typed against', async () => {
    const { visit, rows } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    (rows.get('k1') as Row).name = 'Probst Söhne';
    visit();
    const dialog = await edit('Probst Söhne');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Eingaben verwerfen' }));
    expect(field(dialog, 'Name')).toHaveValue('Probst Söhne');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rückgängig' }));
    expect(field(dialog, 'Name')).toHaveValue('Probst AG Holzbau');
    expect(within(dialog).getByText(/Inzwischen geändert: Probst Söhne/)).toBeInTheDocument();
  });

  it('an erased contact takes the change with it, said until the next form opens', async () => {
    const { visit, rows, erased } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    rows.set('k1', { id: 'k1', partyRole: 'customer', kind: 'company', name: 'Anonymisiert', email: null, address: null });
    erased.add('k1');
    visit();
    expect(await screen.findByText(/Deine Änderung wurde nicht behalten/)).toBeInTheDocument();
    expect(held()).toEqual([]);
    await edit('Gartenbau Muster');
    expect(screen.queryByText(/Deine Änderung wurde nicht behalten/)).toBeNull();
  });

  it('of a contact merged meanwhile it becomes a change of the one that stayed: marked, readable, refusable', async () => {
    const { visit, rows, merged, writes } = book();
    visit();
    const typed = await edit('Gartenbau Muster');
    await userEvent.type(field(typed, 'E-Mail'), 'neu@garten.example');
    await userEvent.type(field(typed, 'Name'), ' AG');
    cleanup();
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    visit();
    await userEvent.click(await screen.findByText('Gärtnerei Muster'));
    const drawer = await screen.findByRole('dialog', { name: /Gärtnerei Muster/ });
    expect(await within(drawer).findByText('Nicht gespeichert')).toBeInTheDocument();
    expect(held()).toEqual([expect.stringMatching(/contacts\.edit\/k3$/)]);
    await userEvent.click(within(drawer).getByRole('button', { name: 'Bearbeiten' }));
    const dialog = await screen.findByRole('dialog', { name: 'Kontakt bearbeiten' });
    // Nobody had an e-mail there: it simply stands. The name is another one, and the form says so.
    expect(field(dialog, 'E-Mail')).toHaveValue('neu@garten.example');
    expect(field(dialog, 'Name')).toHaveValue('Gartenbau Muster AG');
    expect(within(dialog).getAllByText(/Inzwischen/)).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Übernehmen: Gärtnerei Muster' }));
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes).toEqual([expect.objectContaining({ contactId: 'k3', patch: { email: 'neu@garten.example' } })]);
    expect(held()).toEqual([]);
  });

  it('merged while the form is open: the refusal says where the typed text is, and there it is', async () => {
    const { visit, rows, merged, world } = book();
    visit();
    const dialog = await edit('Gartenbau Muster');
    await userEvent.type(field(dialog, 'E-Mail'), 'neu@garten.example');
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    world.refuse = 'contact_merged';
    await save(dialog);
    expect(await within(dialog).findByText(/Deine Eingaben stehen beim Kontakt, der geblieben ist/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(held()).toEqual([expect.stringMatching(/contacts\.edit\/k3$/)]));
  });

  it('«Bearbeiten» on a row the list read a while ago: an erased contact opens no form, a merged one leads to the one that stayed', async () => {
    const { visit, rows, erased, merged } = book();
    visit();
    const ask = async (name: string) => {
      await userEvent.click(await screen.findByRole('button', { name: `Weitere Aktionen für Kontakt ${name}` }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
    };
    await screen.findByText('Probst AG');
    erased.add('k1');
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    await ask('Probst AG');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    await ask('Gartenbau Muster');
    expect(await screen.findByRole('dialog', { name: /Gärtnerei Muster/ })).toBeInTheDocument();
  });

  it('a read that fails lets nothing go', async () => {
    const { visit, world } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    world.broken = true;
    visit();
    await userEvent.click(await screen.findByText('Probst AG'));
    expect(await within(await screen.findByRole('dialog', { name: /Probst AG/ })).findByText('Nicht gespeichert')).toBeInTheDocument();
    expect(held()).toHaveLength(1);
  });

  it('an address whose save had no answer is no change any more, and neither is an e-mail', async () => {
    const { visit, world, rows, writes } = book();
    visit();
    const dialog = await edit('Probst AG');
    world.lost = world.broken = true;
    await userEvent.clear(field(dialog, 'Strasse'));
    await userEvent.type(field(dialog, 'Strasse'), 'Bachweg');
    await userEvent.clear(field(dialog, 'E-Mail'));
    await save(dialog);
    await within(dialog).findByRole('alert');
    cleanup();
    world.lost = world.broken = false;
    visit();
    await edit('Probst AG');
    cleanup();
    expect(held()).toEqual([]);
    // Moved later by somebody else: the form shows that, and saving another field leaves it alone.
    (rows.get('k1') as Row).address = { ...HOME, street: 'Neugasse', houseNo: '5' };
    visit();
    const again = await edit('Probst AG');
    expect(field(again, 'Strasse')).toHaveValue('Neugasse');
    await userEvent.type(field(again, 'E-Mail'), 'neu@probst.example');
    await save(again);
    // The save found in the books had used its key up, so this one is sent again under another.
    await waitFor(() => expect(writes).toHaveLength(3));
    expect(writes.slice(1).map(({ patch }) => Object.keys(patch as object))).toEqual([['email'], ['email']]);
  });

  it('a late answer never replaces the form somebody types in: not a new contact, not another one', async () => {
    const { visit, world } = book();
    let answer = () => {};
    world.slow.set('k1', new Promise((done) => (answer = done)));
    const ask = async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Weitere Aktionen für Kontakt Probst AG' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
    };
    visit();
    await ask();
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
    const fresh = await screen.findByRole('dialog', { name: 'Neuer Kontakt' });
    await userEvent.type(field(fresh, 'Name'), 'Malerei');
    await act(async () => answer());
    expect(field(screen.getByRole('dialog', { name: 'Neuer Kontakt' }), 'Name')).toHaveValue('Malerei');
    cleanup();

    world.slow.set('k1', new Promise((done) => (answer = done)));
    visit();
    await ask();
    const other = await edit('Gartenbau Muster');
    await userEvent.type(field(other, 'Name'), ' AG');
    await act(async () => answer());
    expect(field(screen.getByRole('dialog', { name: 'Kontakt bearbeiten' }), 'Name')).toHaveValue('Gartenbau Muster AG');
  });

  it('typed on while the save is out: what stays was typed against what this person had just saved', async () => {
    const { visit, world, writes } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), ' Holzbau');
    await save(dialog);
    await userEvent.type(field(dialog, 'Name'), ' und Sägerei');
    await act(async () => done());
    // It is not saved yet: the form stays with it, says nothing of somebody else, and it waits when the form is left.
    expect(field(dialog, 'Name')).toHaveValue('Probst AG Holzbau und Sägerei');
    expect(within(dialog).queryByText(/Inzwischen/)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(held()).toHaveLength(1);
    const again = await edit('Probst AG Holzbau');
    expect(field(again, 'Name')).toHaveValue('Probst AG Holzbau und Sägerei');
    expect(within(again).queryByText(/Inzwischen/)).toBeNull();
    await save(again);
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({ patch: { name: 'Probst AG Holzbau und Sägerei' }, expected: { name: 'Probst AG Holzbau' } });
  });

  it('a field first changed after the form was found again is measured against what it showed then', async () => {
    const { visit, rows } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    (rows.get('k1') as Row).email = 'neu@probst.example';
    visit();
    const dialog = await edit('Probst AG');
    expect(field(dialog, 'E-Mail')).toHaveValue('neu@probst.example');
    await userEvent.type(field(dialog, 'E-Mail'), 'x');
    expect(within(dialog).queryByText(/Inzwischen/)).toBeNull();
    cleanup();
    visit();
    expect(within(await edit('Probst AG')).queryByText(/Inzwischen/)).toBeNull();
  });

  it('the employer and the kind: each says what became of the other, and taking the employer takes the person', async () => {
    const { visit, rows, writes } = book();
    rows.set('p1', { id: 'p1', partyRole: 'customer', kind: 'person', name: 'Lena Probst', companyContactId: 'k1', email: null, defaultCurrency: 'CHF', address: null });
    visit();
    let dialog = await edit('Lena Probst');
    const pick = async (inside: HTMLElement, label: string, option: string) => {
      await userEvent.click(within(inside).getByRole('combobox', { name: label }));
      await userEvent.click(await screen.findByRole('option', { name: option }));
    };
    // Changed to a company here, given another employer there.
    await pick(dialog, 'Art', 'Firma');
    (rows.get('p1') as Row).companyContactId = 'k2';
    await save(dialog);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Übernehmen: Gartenbau Muster' }));
    expect(within(dialog).getByRole('combobox', { name: 'Art' })).toHaveTextContent('Person');
    expect(within(dialog).queryByText(/Inzwischen/)).toBeNull();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    // Given an employer here, made a company there.
    await pick(dialog, 'Arbeitgeber', 'Probst AG');
    Object.assign(rows.get('p1') as Row, { kind: 'company', companyContactId: null });
    await save(dialog);
    dialog = await screen.findByRole('dialog', { name: 'Kontakt bearbeiten' });
    expect(await within(dialog).findByRole('button', { name: 'Übernehmen: Firma' })).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: 'Arbeitgeber' })).toHaveTextContent('Probst AG');
    expect(writes.at(-1)).toMatchObject({ expected: { kind: 'person', companyContactId: 'k2' } });
    // Saved once more, both are said and go out together.
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes.at(-1)).toMatchObject({ patch: { kind: 'person', companyContactId: 'k1' }, expected: { kind: 'company', companyContactId: null } });
  });

  it('another person finds nothing of it', async () => {
    const { visit } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    personIs('user_2');
    visit();
    expect(field(await edit('Probst AG'), 'Name')).toHaveValue('Probst AG');
  });

  const patches = (writes: Record<string, unknown>[]) => writes.map(({ patch, expected }) => [patch, expected]);
  const typeName = async (dialog: HTMLElement, text: string) => {
    await userEvent.clear(field(dialog, 'Name'));
    await userEvent.type(field(dialog, 'Name'), text);
  };
  /** Typed, saved, and no answer: `arrived` says whether the books took it. */
  async function unanswered(world: ReturnType<typeof book>['world'], dialog: HTMLElement, text: string, arrived: boolean) {
    await typeName(dialog, text);
    world.lost = true;
    if (!arrived) world.arriving = Promise.reject(new Error('gone'));
    world.arriving.catch(() => undefined);
    await save(dialog);
    await within(dialog).findByRole('alert');
    world.lost = false;
    world.arriving = Promise.resolve();
  }

  it.each([true, false])('a save without an answer: the form says so and stays, and saving again settles it (it had arrived: %s)', async (arrived) => {
    const { visit, world, rows, writes } = book();
    visit();
    const dialog = await edit('Probst AG');
    await unanswered(world, dialog, 'Probst Holzbau', arrived);
    expect(rows.get('k1')?.name).toBe(arrived ? 'Probst Holzbau' : 'Probst AG');
    expect(held()).toHaveLength(1);
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Probst Holzbau')).toBeInTheDocument();
    // Arrived already: the second send is another one under the same key, so it is refused, and goes again under a new key.
    expect([rows.get('k1')?.name, writes.length, held()]).toEqual(['Probst Holzbau', arrived ? 3 : 2, []]);
    expect(writes[1]).toEqual({ ...writes[0], attempt: 2 });
  });

  it.each([
    [true, 'Probst AG'],
    [true, 'Probst Söhne'],
    [false, 'Probst AG'],
    [false, 'Probst Söhne'],
  ])('no answer, then typed back or on: one more click stores what stands there (arrived %s, then «%s»)', async (arrived, then) => {
    const { visit, world, rows } = book();
    visit();
    const dialog = await edit('Probst AG');
    await unanswered(world, dialog, 'Probst X', arrived);
    await typeName(dialog, then);
    // Somebody else changed another field: it is not written over by what this form shows of it.
    (rows.get('k1') as Row).email = 'neu@probst.example';
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')).toMatchObject({ name: then, email: 'neu@probst.example' });
    expect(held()).toEqual([]);
  });

  it.each([
    ['the field itself', true, { name: 'Probst Fremd' }, 'Probst X'],
    ['the field itself, never arrived', false, { name: 'Probst Fremd' }, 'Probst X'],
    ['a second one typed since', true, { email: 'fremd@probst.example' }, 'Probst X'],
  ])('no answer, and somebody else changed %s: the click stops and says it, the next one has seen it', async (_what, arrived, theirs, mine) => {
    const { visit, world, rows } = book();
    visit();
    const dialog = await edit('Probst AG');
    await unanswered(world, dialog, mine, arrived);
    if ('email' in theirs) {
      await userEvent.clear(field(dialog, 'E-Mail'));
      await userEvent.type(field(dialog, 'E-Mail'), 'mein@probst.example');
    }
    Object.assign(rows.get('k1') as Row, theirs);
    await save(dialog);
    const line = await within(dialog).findByText(new RegExp(`Inzwischen geändert: ${Object.values(theirs)[0]}`));
    expect(within(dialog).getAllByText(/Inzwischen/)).toHaveLength(1);
    expect(rows.get('k1')).toMatchObject(theirs);
    // The second click of a double click saw nothing of it.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }), { detail: 2 });
    await act(() => new Promise((go) => setTimeout(go, 0)));
    expect(rows.get('k1')).toMatchObject(theirs);
    expect(line).toBeInTheDocument();
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')).toMatchObject({ name: mine, ...('email' in theirs ? { email: 'mein@probst.example' } : {}) });
  });

  it('a field that was empty, no answer, emptied again: it is empty in the books', async () => {
    const { visit, world, rows, writes } = book();
    visit();
    const dialog = await edit('Gartenbau Muster');
    world.lost = true;
    await userEvent.type(field(dialog, 'E-Mail'), 'zwei@garten.example');
    await userEvent.type(field(dialog, 'Ort'), 'Musterwil');
    await save(dialog);
    await within(dialog).findByRole('alert');
    world.lost = false;
    await userEvent.clear(field(dialog, 'E-Mail'));
    await userEvent.clear(field(dialog, 'Ort'));
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k2')).toMatchObject({ email: null });
    expect(patches(writes).at(-1)?.[0]).toMatchObject({ email: null });
    expect(Object.values((rows.get('k2')?.address ?? {}) as object).join('')).toBe('');
  });

  it('a save that arrives after a later one is not written: typed back stays typed back', async () => {
    const { visit, world, rows } = book();
    let arrive = () => {};
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    world.arriving = new Promise((go) => (arrive = go));
    await save(dialog);
    cleanup();
    world.arriving = Promise.resolve();
    visit();
    const again = await edit('Probst AG');
    expect(field(again, 'Name')).toHaveValue('Probst AGX');
    await userEvent.type(field(again, 'Name'), '{Backspace}');
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => arrive());
    await act(() => new Promise((go) => setTimeout(go, 0)));
    expect(rows.get('k1')?.name).toBe('Probst AG');
    expect(held()).toEqual([]);
  });

  it('typed back and left without another save: it is found again, and it is still to be saved', async () => {
    const { visit, world, rows } = book();
    visit();
    const dialog = await edit('Probst AG');
    await unanswered(world, dialog, 'Probst X', true);
    await typeName(dialog, 'Probst AG');
    cleanup();
    visit();
    const again = await edit('Probst X');
    expect(field(again, 'Name')).toHaveValue('Probst AG');
    expect(within(again).queryByText(/Inzwischen/)).toBeNull();
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect([rows.get('k1')?.name, held()]).toEqual(['Probst AG', []]);
  });

  it('left while the save is out and opened again: the answer shows what the books hold, not what was sent', async () => {
    const { visit, world, rows } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    cleanup();
    visit();
    const again = await edit('Probst AGX');
    (rows.get('k1') as Row).name = 'Probst Fremd';
    await userEvent.type(field(again, 'E-Mail'), 'x');
    await act(async () => done());
    await waitFor(() => expect(field(again, 'Name')).toHaveValue('Probst Fremd'));
    expect(field(again, 'E-Mail')).toHaveValue('alt@probst.examplex');
    expect(within(again).queryByText(/Inzwischen/)).toBeNull();
  });

  it('an answer older than a later save says nothing any more', async () => {
    const { visit, world, rows } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    cleanup();
    world.saving = Promise.resolve();
    visit();
    const again = await edit('Probst AGX');
    await typeName(again, 'Probst Y');
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const third = await edit('Probst Y');
    await act(async () => done());
    await act(() => new Promise((go) => setTimeout(go, 0)));
    expect(field(third, 'Name')).toHaveValue('Probst Y');
    expect([rows.get('k1')?.name, held()]).toEqual(['Probst Y', []]);
  });

  it.each([true, false])('«Eingaben verwerfen» after a save without an answer shows what the books hold, or says that it does not know (readable: %s)', async (readable) => {
    const { visit, world, writes } = book();
    visit();
    const first = await edit('Probst AG');
    await unanswered(world, first, 'Probst X', true);
    await typeName(first, 'Probst Y');
    cleanup();
    visit();
    const dialog = await edit('Probst X');
    world.broken = !readable;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Eingaben verwerfen' }));
    if (readable) await waitFor(() => expect(field(dialog, 'Name')).toHaveValue('Probst X'));
    else expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect([writes.length, field(dialog, 'Name').getAttribute('value')]).toEqual([1, 'Probst X']);
  });

  it('«Eingaben verwerfen» while the save is out waits for its answer', async () => {
    const { visit, world } = book();
    let arrive = () => {};
    world.arriving = new Promise((go) => (arrive = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    cleanup();
    visit();
    const again = await edit('Probst AG');
    await userEvent.click(within(again).getByRole('button', { name: 'Eingaben verwerfen' }));
    expect(field(again, 'Name')).toHaveValue('Probst AG');
    await act(async () => arrive());
    await waitFor(() => expect(field(again, 'Name')).toHaveValue('Probst AGX'));
    expect(within(again).queryByText(/Inzwischen/)).toBeNull();
  });

  /** Found again with a save on its way, and let go of: the form shows «Probst AG», and `answer` ends that save. */
  async function letGoInFlight() {
    const made = book();
    let answer = () => {};
    made.visit();
    const dialog = await edit('Probst AG');
    made.world.arriving = new Promise((go) => (answer = go));
    await typeName(dialog, 'Probst X');
    await save(dialog);
    cleanup();
    made.world.arriving = Promise.resolve();
    made.visit();
    const again = await edit('Probst AG');
    await userEvent.click(within(again).getByRole('button', { name: 'Eingaben verwerfen' }));
    return { ...made, again, answer };
  }
  const settled = () => act(() => new Promise((go) => setTimeout(go, 0)));

  it('a save let go of is still on its way: the next click waits for it, shows what the books hold and sends nothing', async () => {
    const { again, answer, writes, rows } = await letGoInFlight();
    await typeName(again, 'Probst Y');
    await save(again);
    await settled();
    expect(writes).toHaveLength(1);
    await act(async () => answer());
    expect(await within(again).findByText(/Inzwischen geändert: Probst X/)).toBeInTheDocument();
    expect([writes.length, rows.get('k1')?.name]).toEqual([1, 'Probst X']);
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect([rows.get('k1')?.name, held()]).toEqual(['Probst Y', []]);
  });

  it.each([true, false])('a form closed and opened again while a save let go of is on its way reads the books when it has ended (clicked meanwhile: %s)', async (clicked) => {
    const { again, answer, writes } = await letGoInFlight();
    await userEvent.click(within(again).getByRole('button', { name: 'Abbrechen' }));
    const third = await edit('Probst AG');
    if (clicked) await save(third);
    await act(async () => answer());
    await waitFor(() => expect(field(screen.getByRole('dialog', { name: 'Kontakt bearbeiten' }), 'Name')).toHaveValue('Probst X'));
    expect(writes).toHaveLength(1);
  });

  it.each([false, true])('«Eingaben verwerfen» while the books cannot be read: «Speichern» reads them, shows them and sends nothing (another field typed: %s)', async (typed) => {
    const { visit, world, writes, rows } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), 'X');
    cleanup();
    visit();
    const dialog = await edit('Probst AG');
    world.lost = true;
    await save(dialog);
    await within(dialog).findByRole('alert');
    world.lost = false;
    world.broken = true;
    await userEvent.click(within(dialog).getByRole('button', { name: 'Eingaben verwerfen' }));
    await within(dialog).findByRole('alert');
    if (typed) await userEvent.type(field(dialog, 'E-Mail'), 'x');
    // Still not to be read: the form stays and says so.
    await save(dialog);
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    world.broken = false;
    await save(dialog);
    await waitFor(() => expect(field(dialog, 'Name')).toHaveValue('Probst AGX'));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Seit dem Klick hat sich etwas geändert');
    expect(writes).toHaveLength(1);
    expect(field(dialog, 'E-Mail')).toHaveValue(typed ? 'alt@probst.examplex' : 'alt@probst.example');
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')).toMatchObject({ name: 'Probst AGX', email: typed ? 'alt@probst.examplex' : 'alt@probst.example' });
  });

  /** Let go of with no answer, and it has not arrived: the books were read and hold «Probst AG». It arrives with `arrive`. */
  async function letGoAstray() {
    const made = book();
    made.visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), 'X');
    cleanup();
    made.visit();
    const dialog = await edit('Probst AG');
    made.world.astray = true;
    await save(dialog);
    await within(dialog).findByRole('alert');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Eingaben verwerfen' }));
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
    expect(field(dialog, 'Name')).toHaveValue('Probst AG');
    const arrive = async () => {
      await act(async () => made.world.stray.forEach((go) => go()));
      await settled();
    };
    return { ...made, dialog, arrive };
  }

  it('a save let go of arrives after the books were read: the next save finds it, shows it, and does not close on the old name', async () => {
    const { dialog, arrive, rows } = await letGoAstray();
    await arrive();
    expect(rows.get('k1')?.name).toBe('Probst AGX');
    await userEvent.type(field(dialog, 'E-Mail'), 'x');
    await save(dialog);
    await waitFor(() => expect(field(dialog, 'Name')).toHaveValue('Probst AGX'));
    expect(rows.get('k1')?.email).toBe('alt@probst.example');
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')).toMatchObject({ name: 'Probst AGX', email: 'alt@probst.examplex' });
  });

  it('a save let go of arrives after a later one was stored: it is not written any more', async () => {
    const { dialog, arrive, rows } = await letGoAstray();
    await typeName(dialog, 'Probst Y');
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    (rows.get('k1') as Row).name = 'Probst AG';
    await arrive();
    expect(rows.get('k1')?.name).toBe('Probst AG');
  });

  it('no answer, typed on, and somebody else wrote the same: the save on its way is still open, so the change still waits', async () => {
    const { visit, world, rows } = book();
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    world.astray = true;
    await save(dialog);
    await within(dialog).findByRole('alert');
    await typeName(dialog, 'Probst Y');
    cleanup();
    (rows.get('k1') as Row).name = 'Probst Y';
    visit();
    const again = await edit('Probst Y');
    expect(held()).toHaveLength(1);
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    (rows.get('k1') as Row).name = 'Probst AG';
    await act(async () => world.stray.forEach((go) => go()));
    await settled();
    expect([rows.get('k1')?.name, held()]).toEqual(['Probst AG', []]);
  });

  it('one own value and one of somebody else in one refusal: the click stops, says the foreign one alone, and writes over neither', async () => {
    const { visit, world, rows, writes } = book();
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'E-Mail'), 'x');
    await unanswered(world, dialog, 'Probst X', true);
    (rows.get('k1') as Row).email = 'fremd@probst.example';
    await typeName(dialog, 'Probst Y');
    await save(dialog);
    expect(await within(dialog).findByText(/Inzwischen geändert: fremd@probst\.example/)).toBeInTheDocument();
    expect(within(dialog).getAllByText(/Inzwischen/)).toHaveLength(1);
    expect(rows.get('k1')).toMatchObject({ name: 'Probst X', email: 'fremd@probst.example' });
    // Once under the old key, once under a new one, and then no more in this click.
    expect(writes).toHaveLength(3);
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')).toMatchObject({ name: 'Probst Y', email: 'alt@probst.examplex' });
  });

  it('Enter held down on «Speichern» is one click', async () => {
    const { visit } = book();
    visit();
    const button = within(await edit('Probst AG')).getByRole('button', { name: 'Speichern' });
    // `false`: the browser makes no click of it.
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
  });

  /** Typed, saved, the form closed, and the answer comes by hand. */
  async function answeredLate(refusal: string | null) {
    const made = book();
    let answer = () => {};
    made.visit();
    const dialog = await edit('Gartenbau Muster');
    made.world.arriving = new Promise((go) => (answer = go));
    await userEvent.type(field(dialog, 'E-Mail'), 'zwei@garten.example');
    await save(dialog);
    made.world.refuse = refusal;
    return { ...made, dialog, answer };
  }

  it.each([null, 'invalid_vat_number'])('a late answer puts nothing back into the storage once another person is there (%s)', async (refusal) => {
    const { answer } = await answeredLate(refusal);
    cleanup();
    personIs('user_2');
    keepOnlyOf('user_2');
    expect(held()).toEqual([]);
    await act(async () => answer());
    await settled();
    expect(held()).toEqual([]);
  });

  it('a late answer puts nothing back of an erased contact', async () => {
    const { answer, dialog, erased, visit } = await answeredLate('contact_erased');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    erased.add('k2');
    cleanup();
    visit();
    await waitFor(() => expect(held()).toEqual([]));
    await act(async () => answer());
    await settled();
    expect(held()).toEqual([]);
  });

  it('a late answer about a merged contact leaves its change once, at the one that stayed', async () => {
    const { answer, merged, rows, visit } = await answeredLate('contact_merged');
    cleanup();
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    visit();
    await waitFor(() => expect(held()).toEqual([expect.stringMatching(/k3$/)]));
    await act(async () => answer());
    await settled();
    expect(held()).toEqual([expect.stringMatching(/k3$/)]);
  });

  it('under «ask» a save without an answer is still known in this window', async () => {
    const { visit, world, rows } = book();
    const prefs = new PrefsStore(null, null, { useCache: false });
    prefs.seed('forms.keep_entries', 'ask');
    visit(prefs);
    const dialog = await edit('Probst AG');
    await unanswered(world, dialog, 'Probst X', true);
    await typeName(dialog, 'Probst AG');
    cleanup();
    visit(prefs);
    const again = await edit('Probst X');
    expect(field(again, 'Name')).toHaveValue('Probst AG');
    await save(again);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')?.name).toBe('Probst AG');
  });

  it('the answer comes when the page shows another company: its list is not read into that one', async () => {
    const { visit, world, lists } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    await userEvent.click(screen.getByText('Andere Firma'));
    await waitFor(() => expect(lists.at(-1)).toBe('ws_other'));
    const before = lists.length;
    await act(async () => done());
    await act(() => new Promise((go) => setTimeout(go, 0)));
    expect(lists.slice(before)).not.toContain('ws_test');
  });

  it('typed back while the save is out: the form stays, and the next save takes it back in the books', async () => {
    const { visit, world, rows } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    await userEvent.type(field(dialog, 'Name'), '{Backspace}');
    await act(async () => done());
    expect(field(dialog, 'Name')).toHaveValue('Probst AG');
    expect(rows.get('k1')?.name).toBe('Probst AGX');
    await save(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rows.get('k1')?.name).toBe('Probst AG');
  });

  it('typed on, left, and the answer comes after: found again, the own value is nobody else’s change', async () => {
    const { visit, world } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const dialog = await edit('Probst AG');
    await userEvent.type(field(dialog, 'Name'), 'X');
    await save(dialog);
    await userEvent.type(field(dialog, 'Name'), 'Y');
    cleanup();
    await act(async () => done());
    visit();
    const again = await edit('Probst AGX');
    expect(field(again, 'Name')).toHaveValue('Probst AGXY');
    expect(within(again).queryByText(/Inzwischen/)).toBeNull();
  });

  it('a late answer never closes the form of another contact', async () => {
    const { visit, world } = book();
    let done = () => {};
    world.saving = new Promise((go) => (done = go));
    visit();
    const first = await edit('Probst AG');
    await userEvent.type(field(first, 'Name'), 'X');
    await save(first);
    await userEvent.click(within(first).getByRole('button', { name: 'Abbrechen' }));
    await userEvent.type(field(await edit('Gartenbau Muster'), 'Name'), ' AG');
    await act(async () => done());
    expect(await screen.findByText('Probst AGX')).toBeInTheDocument();
    expect(field(screen.getByRole('dialog', { name: 'Kontakt bearbeiten' }), 'Name')).toHaveValue('Gartenbau Muster AG');
  });

  it.each(['changed', 'merged'])('an employer typed for a person who is a «Firma» by now (%s) stands there, and the line says it', async (how) => {
    const { visit, rows, merged, writes } = book();
    const person = { id: 'p1', partyRole: 'customer', kind: 'person', name: 'Lena Probst', companyContactId: null, email: null, vatNumber: null, paymentTermsDays: null, defaultCurrency: 'CHF', address: null };
    rows.set('p1', person);
    visit();
    const typed = await edit('Lena Probst');
    await userEvent.click(within(typed).getByRole('combobox', { name: 'Arbeitgeber' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Probst AG' }));
    cleanup();
    if (how === 'changed') (rows.get('p1') as Row).kind = 'company';
    else {
      rows.set('k3', { ...person, id: 'k3', kind: 'company', name: 'Gärtnerei Muster' });
      merged.set('p1', 'k3');
      visit();
      await waitFor(() => expect(held()).toEqual([expect.stringMatching(/k3$/)]));
      cleanup();
    }
    const now = how === 'changed' ? 'Lena Probst' : 'Gärtnerei Muster';
    visit();
    let dialog = await edit(now);
    expect(within(dialog).getByRole('combobox', { name: 'Arbeitgeber' })).toHaveTextContent('Probst AG');
    expect(within(dialog).getByText(/Inzwischen geändert: Firma/)).toBeInTheDocument();
    // Taking the «Firma» lets go of the employer with it, also when the form is left and opened again.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Übernehmen: Firma' }));
    cleanup();
    expect(held()).toEqual([]);
    visit();
    dialog = await edit(now);
    expect(within(dialog).queryByRole('combobox', { name: 'Arbeitgeber' })).toBeNull();
    expect(writes).toEqual([]);
  });

  it('merged into a contact that has a change of its own: both wait, one after the other, and the refusal promises nothing', async () => {
    const { visit, rows, merged, world } = book();
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    visit();
    await userEvent.type(field(await edit('Gärtnerei Muster'), 'E-Mail'), 'drei@garten.example');
    cleanup();
    visit();
    let dialog = await edit('Gartenbau Muster');
    await userEvent.type(field(dialog, 'E-Mail'), 'zwei@garten.example');
    merged.set('k2', 'k3');
    world.refuse = 'contact_merged';
    await save(dialog);
    expect(await within(dialog).findByText(/Deine Eingaben sind nicht gespeichert/)).toBeInTheDocument();
    cleanup();
    world.refuse = null;
    for (const mail of ['drei@garten.example', 'zwei@garten.example']) {
      visit();
      await screen.findByText('Gärtnerei Muster');
      await waitFor(() => expect(held().some((k) => k.endsWith('k3'))).toBe(true));
      dialog = await edit('Gärtnerei Muster');
      expect(field(dialog, 'E-Mail')).toHaveValue(mail);
      await save(dialog);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(rows.get('k3')?.email).toBe(mail);
      cleanup();
    }
    expect(held()).toEqual([]);
  });

  it('under «ask» nothing is kept, so a merged contact promises nothing either', async () => {
    const prefs = new PrefsStore(null, null, { useCache: false });
    prefs.seed('forms.keep_entries', 'ask');
    const { visit, world } = book();
    visit(prefs);
    const dialog = await edit('Gartenbau Muster');
    await userEvent.type(field(dialog, 'E-Mail'), 'zwei@garten.example');
    world.refuse = 'contact_merged';
    await save(dialog);
    expect(await within(dialog).findByText(/Deine Eingaben sind nicht gespeichert/)).toBeInTheDocument();
  });

  it('«Bearbeiten» on a merged contact reads the list again: the retired row is gone', async () => {
    const { visit, rows, merged } = book();
    visit();
    await screen.findByText('Gartenbau Muster');
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen für Kontakt Gartenbau Muster' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
    await waitFor(() => expect(screen.queryByText('Gartenbau Muster')).toBeNull());
  });

  it('the company changed while the contact was still read: its form does not open there', async () => {
    const { visit, world } = book();
    let answer = () => {};
    visit();
    await screen.findByText('Probst AG');
    world.slow.set('k1', new Promise((done) => (answer = done)));
    await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen für Kontakt Probst AG' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Bearbeiten' }));
    await userEvent.click(screen.getByRole('button', { name: 'Andere Firma' }));
    await act(async () => answer());
    await screen.findByText('Probst AG');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a change is not moved to another contact by an answer that comes when the page is left', async () => {
    const { visit, world, rows, merged } = book();
    visit();
    await userEvent.type(field(await edit('Gartenbau Muster'), 'E-Mail'), 'zwei@garten.example');
    cleanup();
    rows.set('k3', { id: 'k3', partyRole: 'customer', kind: 'company', name: 'Gärtnerei Muster', email: null, defaultCurrency: 'CHF', address: null });
    merged.set('k2', 'k3');
    let answer = () => {};
    world.slow.set('k2', new Promise((done) => (answer = done)));
    visit();
    await screen.findByText('Gärtnerei Muster');
    cleanup();
    await act(async () => answer());
    expect(held()).toEqual([expect.stringMatching(/k2$/)]);
    visit();
    await waitFor(() => expect(held()).toEqual([expect.stringMatching(/k3$/)]));
  });

  it('found again, taken, and typed anew: measured against what stands there now, not against the first time', async () => {
    const { visit, rows } = book();
    visit();
    await userEvent.type(field(await edit('Probst AG'), 'Name'), ' Holzbau');
    cleanup();
    (rows.get('k1') as Row).name = 'Probst Söhne';
    visit();
    const dialog = await edit('Probst Söhne');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Übernehmen: Probst Söhne' }));
    await userEvent.type(field(dialog, 'Name'), ' GmbH');
    expect(within(dialog).queryByText(/Inzwischen/)).toBeNull();
  });
});

/** Critic 3: the form closes by itself only when the books are known and hold what it shows. */
describe('a contact whose books are not known', () => {
  const tick = () => act(() => new Promise((go) => setTimeout(go, 0)));
  const enter = (dialog: HTMLElement, label: string, value: string) => fireEvent.change(field(dialog, label), { target: { value } });
  const wait = (ms: number) => act(() => new Promise((go) => setTimeout(go, ms)));
  const isOpen = () => screen.queryByRole('dialog') !== null;

  it('stored after its form was left, and the reading fails: the old name typed back is a correction, and it is saved', async () => {
    const { visit, world, rows } = book();
    let arrive = () => {};
    visit();
    let dialog = await edit('Probst AG');
    world.arriving = new Promise((go) => (arrive = go));
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    cleanup();
    visit();
    dialog = await edit('Probst AG');
    world.broken = true;
    await act(async () => arrive());
    await tick();
    expect(rows.get('k1')?.name).toBe('Probst X');
    enter(dialog, 'Name', 'Probst AG');
    await save(dialog);
    expect(isOpen()).toBe(true);
    world.broken = false;
    await save(dialog);
    expect([isOpen(), (field(dialog, 'Name') as HTMLInputElement).value]).toEqual([true, 'Probst AG']);
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(rows.get('k1')?.name).toBe('Probst AG');
  });

  it('sent, emptied again and sent, both without an answer: found again, the first one may still come, and the last word stands', async () => {
    const { visit, world, rows } = book();
    visit();
    let dialog = await edit('Gartenbau Muster');
    for (const mail of ['a@garten.example', '']) {
      world.astray = true;
      enter(dialog, 'E-Mail', mail);
      await save(dialog);
      await tick();
    }
    cleanup();
    visit();
    dialog = await edit('Gartenbau Muster');
    await act(async () => world.stray[0]?.());
    expect(rows.get('k2')?.email).toBe('a@garten.example');
    enter(dialog, 'Name', 'Gartenbau Neu');
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    expect([rows.get('k2')?.name, rows.get('k2')?.email]).toEqual(['Gartenbau Neu', null]);
  });

  /** A change let go of without an answer, and the first reading after it still out. */
  async function letGoAndReads() {
    const its = book();
    const { visit, world } = its;
    visit();
    enter(await edit('Probst AG'), 'Name', 'Probst X');
    cleanup();
    visit();
    const dialog = await edit('Probst AG');
    world.astray = true;
    await save(dialog);
    await within(dialog).findByRole('alert');
    const reads: (() => void)[] = [];
    world.asked = () => new Promise((go) => reads.push(go));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Eingaben verwerfen' }));
    await tick();
    return { ...its, dialog, reads };
  }

  it('a click waits for the reading that is out, it does not start a second one', async () => {
    const { rows, dialog, reads } = await letGoAndReads();
    enter(dialog, 'E-Mail', 'neu@probst.example');
    await save(dialog);
    await tick();
    expect(reads).toHaveLength(1);
    await act(async () => reads[0]?.());
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(rows.get('k1')?.email).toBe('neu@probst.example');
  });

  it('a save of the form before lands while a later one is out: the reading asked between them is older than the answer, and only one after it closes the form', async () => {
    const { visit, world, rows } = book();
    const gate = () => {
      let go = () => {};
      const wait = new Promise<void>((done) => (go = done));
      return { go, wait };
    };
    const [first, second] = [gate(), gate()];
    visit();
    let dialog = await edit('Probst AG');
    world.saving = first.wait;
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    cleanup();
    visit();
    dialog = await edit('Probst X');
    await tick();
    world.saving = Promise.resolve();
    // Its first send meets the key of the one before; the second one, under a new key, takes long.
    let sends = 0;
    Object.defineProperty(world, 'arriving', { get: () => ((sends += 1) === 2 ? second.wait : Promise.resolve()) });
    enter(dialog, 'Name', 'Probst Y');
    await save(dialog);
    const reads: (() => void)[] = [];
    world.asked = () => new Promise((go) => reads.push(go));
    await act(async () => first.go());
    await tick();
    expect([reads.length, rows.get('k1')?.name]).toEqual([1, 'Probst X']);
    await act(async () => second.go());
    for (let i = 0; i < 4; i += 1) await tick();
    expect(rows.get('k1')?.name).toBe('Probst Y');
    await act(async () => reads[0]?.());
    await tick();
    expect((field(dialog, 'Name') as HTMLInputElement).value).toBe('Probst Y');
    for (let i = 1; i < 5; i += 1) {
      expect(isOpen()).toBe(true);
      if (reads[i] === undefined) break;
      await act(async () => reads[i]?.());
      await tick();
      if (!isOpen()) break;
    }
    expect([isOpen(), rows.get('k1')?.name]).toEqual([false, 'Probst Y']);
  });

  it('the same save sent twice, corrected back since: its first copy arrives last and writes nothing', async () => {
    const { visit, world, rows } = book();
    visit();
    let dialog = await edit('Probst AG');
    world.astray = true;
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    await within(dialog).findByRole('alert');
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    dialog = await edit('Probst X');
    enter(dialog, 'Name', 'Probst AG');
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    await act(async () => world.stray[0]?.());
    expect(rows.get('k1')?.name).toBe('Probst AG');
  });

  it('opened with what the list had read long ago, because the books could not be read: the click shows what they hold', async () => {
    const { visit, world, rows, writes } = book();
    visit();
    await screen.findByText('Probst AG');
    rows.set('k1', { ...(rows.get('k1') as Row), name: 'Probst Söhne' });
    world.broken = true;
    const dialog = await edit('Probst AG');
    await tick();
    // Nobody asked for anything yet.
    expect(within(dialog).queryByRole('alert')).toBeNull();
    await save(dialog);
    await tick();
    expect([isOpen(), within(dialog).queryAllByRole('alert').length]).toEqual([true, 1]);
    world.broken = false;
    await save(dialog);
    await tick();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Seit dem Klick');
    expect((field(dialog, 'Name') as HTMLInputElement).value).toBe('Probst Söhne');
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(writes).toHaveLength(0);
  });

  it('a reading answered to a form that is gone makes the next one know nothing', async () => {
    const { visit, world, rows } = book();
    const reads: (() => void)[] = [];
    visit();
    await screen.findByText('Probst AG');
    await edit('Probst AG');
    cleanup();
    visit();
    await screen.findByText('Probst AG');
    world.broken = true;
    const old = await edit('Probst AG');
    await tick();
    world.broken = false;
    world.asked = () => new Promise((go) => reads.push(go));
    await save(old);
    cleanup();
    world.asked = null;
    visit();
    await screen.findByText('Probst AG');
    world.broken = true;
    const dialog = await edit('Probst AG');
    rows.set('k1', { ...(rows.get('k1') as Row), name: 'Probst Söhne' });
    await act(async () => reads.forEach((go) => go()));
    await tick();
    await save(dialog);
    expect([isOpen(), within(dialog).queryAllByRole('alert').length]).toEqual([true, 1]);
  });

  it('left while a click reads the books: nothing is sent, and what was typed is there again', async () => {
    const { visit, world, writes } = book();
    visit();
    await screen.findByText('Probst AG');
    world.broken = true;
    const dialog = await edit('Probst AG');
    await tick();
    world.broken = false;
    let answer = () => {};
    world.asked = () => new Promise((go) => (answer = go));
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    cleanup();
    await act(async () => answer());
    await tick();
    world.asked = null;
    expect(writes).toHaveLength(0);
    visit();
    expect((field(await edit('Probst AG'), 'Name') as HTMLInputElement).value).toBe('Probst X');
  });

  it.each([null, 'transport_error', 'permission_denied'])('the list loads again while somebody types (answered: %s): the form stays the same one', async (fails) => {
    const { visit, world, rows } = book();
    let answer = () => {};
    visit();
    let dialog = await edit('Probst AG');
    world.arriving = new Promise((go) => (answer = go));
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    dialog = await edit('Probst AG');
    const input = field(dialog, 'E-Mail');
    enter(dialog, 'E-Mail', 'neu@probst.example');
    const lists = world.lists.length;
    world.noList = fails;
    await act(async () => answer());
    await waitFor(() => expect(world.lists.length).toBeGreaterThan(lists));
    await wait(700);
    expect(field(screen.getByRole('dialog'), 'E-Mail')).toBe(input);
    await save(screen.getByRole('dialog'));
    await tick();
    if (isOpen()) await save(screen.getByRole('dialog'));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(rows.get('k1')).toMatchObject({ name: 'Probst X', email: 'neu@probst.example' });
  });

  it('erased after the page had read it: the first reading says so, before anybody clicks', async () => {
    const { client, rows, erased } = book();
    erased.add('k1');
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <ContactEditor mode="edit" workspaceId="ws_test" contact={{ ...(rows.get('k1') as Row) } as unknown as Contact} baseCurrency="CHF" onSaved={() => undefined} onClose={() => undefined} />
        </I18nProvider>
      </TillClientProvider>,
    );
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toBeInTheDocument();
  });

  it('switched to «Firma» while somebody else gave an employer: it is shown, and the next click clears it', async () => {
    const { visit, rows } = book();
    Object.assign(rows.get('k2') as Row, { kind: 'person', companyContactId: null });
    visit();
    const dialog = await edit('Gartenbau Muster');
    await tick();
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Art' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Firma' }));
    (rows.get('k2') as Row).companyContactId = 'k1';
    await save(dialog);
    expect(await within(dialog).findByText(/Inzwischen geändert: Probst AG/)).toBeInTheDocument();
    await save(dialog);
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(rows.get('k2')).toMatchObject({ kind: 'company', companyContactId: null });
  });

  it('typed on while a click reads the books: what was typed after the click is not sent by it', async () => {
    const { world, rows, writes, dialog, reads } = await letGoAndReads();
    await act(async () => reads[0]?.());
    // The one let go of arrives, and somebody sets the old name back: the books hold what the screen shows.
    await act(async () => world.stray[0]?.());
    (rows.get('k1') as Row).name = 'Probst AG';
    enter(dialog, 'Name', 'Probst Y');
    await save(dialog);
    await tick();
    enter(dialog, 'Name', 'Probst Yard hal');
    const sent = writes.length;
    await act(async () => reads[1]?.());
    await tick();
    expect([writes.length, isOpen(), rows.get('k1')?.name]).toEqual([sent, true, 'Probst AG']);
  });

  it('a held Enter is stopped on «Speichern», a held Tab moves on', async () => {
    const { visit } = book();
    visit();
    const button = within(await edit('Probst AG')).getByRole('button', { name: 'Speichern' });
    expect(['Enter', 'Tab'].map((key) => fireEvent.keyDown(button, { key, repeat: true }))).toEqual([false, true]);
  });

  it('the page learns the currency of the books while the form stands: shown, not chosen', async () => {
    const { client, rows, writes } = book();
    const row = rows.get('k1') as Row;
    row.defaultCurrency = null;
    const form = (baseCurrency: string) => (
      <TillClientProvider client={client}>
        <I18nProvider>
          <ContactEditor mode="edit" workspaceId="ws_test" contact={{ ...row } as unknown as Contact} baseCurrency={baseCurrency} onSaved={() => undefined} onClose={() => undefined} />
        </I18nProvider>
      </TillClientProvider>
    );
    const { rerender } = render(form('CHF'));
    await tick();
    rerender(form('EUR'));
    const dialog = screen.getByRole('dialog');
    enter(dialog, 'Name', 'Probst X');
    await save(dialog);
    await tick();
    expect(writes.map(({ patch }) => patch)).toEqual([{ name: 'Probst X' }]);
  });
});
