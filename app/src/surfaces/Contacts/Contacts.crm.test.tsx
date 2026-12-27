/**
 * C00's CRM extension of the Kontakte surface: the kind axis, the segment chips, the OP5 timeline,
 * the merge modal, the import review and the revDSG anonymise confirm.
 *
 * The A09 half is covered by `Contacts.test.tsx` and is deliberately not re-tested here. What this
 * file holds is the properties C00 added, and in particular the three that are easy to ship broken:
 * a disabled primary action must state its reason inline (D15), a kind must never be signalled by
 * glyph or colour alone, and axe must run on a SETTLED surface with the drawer and the modal OPEN,
 * because a closed overlay never enters the accessibility tree an audit reads.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import Contacts from './index';
import { parseCsv } from './ImportModal';

type CannedHandler = (input: Record<string, unknown>) => RestResponse;
type Canned = Record<string, RestResponse | CannedHandler>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({
  status: 200,
  body: { ok: true, ...data },
});

const reject = (error: string, status = 422): RestResponse => ({
  status,
  body: { ok: false, error },
});

/**
 * Open a migrated shared <Select> combobox by its accessible name and click the option carrying
 * `value`. The listbox is portaled to <body>, so the option is read from `screen` by its data-value.
 */
async function chooseOption(comboName: string, value: string): Promise<void> {
  await userEvent.click(screen.getByRole('combobox', { name: comboName }));
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with data-value ${value}`);
  await userEvent.click(option);
}

/** A company, a person employed by it, and a duplicate of the company to merge away. */
const CRM_CONTACTS = [
  {
    id: 'k1',
    partyRole: 'customer',
    kind: 'company',
    name: 'Muster AG',
    address: { street: 'Bahnhofstrasse', houseNo: '1', zip: '8001', city: 'Zürich', country: 'CH' },
    vatNumber: 'CHE-123.456.789 MWST',
    email: 'kontakt@muster.ch',
    segments: ['newsletter'],
    roles: [],
  },
  {
    id: 'k2',
    partyRole: 'customer',
    kind: 'person',
    name: 'Anna Muster',
    companyContactId: 'k1',
    address: null,
    segments: [],
    roles: [],
  },
  {
    id: 'k3',
    partyRole: 'customer',
    kind: 'company',
    name: 'Muster Aktiengesellschaft',
    address: null,
    segments: [],
    roles: [],
  },
];

/** Tick one word in a column's funnel. */
async function funnel(column: string, word: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  await userEvent.click(screen.getByRole('checkbox', { name: new RegExp(`^${word}`) }));
  await userEvent.keyboard('{Escape}');
}

function renderContacts(canned: Canned, workspaceId: string | null = 'ws_test', prefs = false) {
  const client = new TillClient(fakeTransport(canned));
  return render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter>
            {prefs ? (
              <PrefsProvider>
                <Contacts />
              </PrefsProvider>
            ) : (
              <Contacts />
            )}
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const happy = (): Canned => ({
  list_contacts: ok({ contacts: CRM_CONTACTS }),
  contacts_timeline: ok({ activities: [] }),
  // E03: the Verlauf tab now leads with the per-contact task list, which reads on tab open. An empty
  // list keeps these C00 tests focused on C00 while the section renders its (empty) five-state shell.
  tasks_list: ok({ tasks: [] }),
  // E00: the Stammdaten tab now mounts the shared LinkedFiles panel, which reads on open. A contact
  // with no attached files renders the empty state (not an error), so these C00 tests keep a single
  // alert to assert on rather than colliding with a spurious files transport banner.
  files_list_linked: ok({ files: [] }),
});

/**
 * Real content on screen AND nothing still announcing itself busy. Auditing the first frame audits
 * the skeleton, which has no drawer, no tabs and no form controls to get wrong: it passes whatever
 * the finished render would have failed.
 */
async function settled(container: HTMLElement, anchor: string): Promise<void> {
  await screen.findAllByText(anchor);
  await waitFor(() => {
    expect(container.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
  });
}

/** Open the detail drawer for one contact by clicking its row, the opener since K-21. */
async function openDrawer(name: string): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('row', { name }));
  return screen.findByRole('dialog');
}

describe('Contacts, the C00 kind axis', () => {
  it('labels every kind in words, not by glyph or colour alone', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    // The row glyph is decorative; the accessible name is the word. Two companies, one person.
    expect(screen.getAllByTitle('Firma')).toHaveLength(2);
    expect(screen.getAllByTitle('Person')).toHaveLength(1);
  });

  it('filters by role and kind in the funnel of their column, over every row read', async () => {
    const listSpy = vi.fn<CannedHandler>(() => ok({ contacts: CRM_CONTACTS }));
    renderContacts({ ...happy(), list_contacts: listSpy });
    await screen.findByRole('row', { name: 'Muster AG' });
    await funnel('Typ', 'Kunde, Person');
    expect(screen.queryByRole('row', { name: 'Muster AG' })).toBeNull();
    expect(screen.getByRole('row', { name: 'Anna Muster' })).toBeInTheDocument();
    expect(listSpy.mock.calls.every((c) => c[0].kind === undefined && c[0].partyRole === undefined)).toBe(true);
  });

  it('keeps the kind as a filter of the engine when the heads have none', async () => {
    const listSpy = vi.fn<CannedHandler>(() => ok({ contacts: CRM_CONTACTS }));
    const off = ok({
      prefs: [{ key: 'tables.header_filter', value: 'off', default: 'on', isDefault: false, stale: false, scope: 'person', schema: { type: 'enum', values: ['off', 'on'] }, area: { id: 'tables', label: { en: 'Tables', 'de-CH': 'Tabellen' } }, label: { en: 'x', 'de-CH': 'x' }, description: { en: 'x', 'de-CH': 'x' }, valueLabels: null }],
    });
    renderContacts({ ...happy(), list_contacts: listSpy, prefs_list: off }, 'ws_test', true);
    await userEvent.click(await screen.findByRole('button', { name: 'Filter hinzufügen' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Art: Person' }));
    await waitFor(() => expect(listSpy.mock.calls.some((c) => c[0].kind === 'person')).toBe(true));
  });
});

describe('Contacts, segment chips', () => {
  it('offers only the segments the loaded rows carry, in the funnel of their column', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    await funnel('Segmente', 'newsletter');
    expect(screen.getByRole('row', { name: 'Muster AG' })).toBeInTheDocument();
    expect(screen.queryByRole('row', { name: 'Anna Muster' })).toBeNull();
  });

  it('toggles E06 ledger-grounding consent through update_contact, C00\'s own write path', async () => {
    const updateSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ ...happy(), update_contact: updateSpy });
    const drawer = await openDrawer('Muster AG');

    // Off by default (US-E06.2), the honest note in place, and ONE write path: a patch on
    // update_contact, never an E06 verb.
    const toggle = within(drawer).getByRole('checkbox', {
      name: 'Entwürfe dürfen die Buchhaltung dieses Kunden verwenden',
    });
    expect(toggle).not.toBeChecked();
    expect(
      within(drawer).getByText('Standardmässig aus. In beiden Fällen wird nichts irgendwohin gesendet.'),
    ).toBeInTheDocument();

    await userEvent.click(toggle);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateSpy.mock.calls[0]?.[0]).toMatchObject({
      contactId: 'k1',
      patch: { ledgerGroundingEnabled: true },
    });
  });

  it('adds a segment through contacts_tag from the drawer', async () => {
    const tagSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ ...happy(), contacts_tag: tagSpy });
    const drawer = await openDrawer('Muster AG');

    await userEvent.type(within(drawer).getByLabelText('Segment hinzufügen'), 'vip');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Hinzufügen' }));

    await waitFor(() => expect(tagSpy).toHaveBeenCalledOnce());
    expect(tagSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      contactId: 'k1',
      segments: ['vip'],
    });
    // §H-IDEMPOTENT reaches the wire: the surface never sends a keyless write.
    expect(tagSpy.mock.calls[0][0].idempotencyKey).toBeTruthy();
  });

  it('states inline why Hinzufügen is disabled rather than offering a dead control (D15)', async () => {
    renderContacts(happy());
    const drawer = await openDrawer('Muster AG');
    expect(within(drawer).getByRole('button', { name: 'Hinzufügen' })).toBeDisabled();
    expect(
      within(drawer).getByText('Gib zuerst ein Segment ein, dann kannst du es hinzufügen.'),
    ).toBeInTheDocument();
  });
});

describe('ContactDrawer, the Verlauf tab (OP5)', () => {
  it('shows an empty timeline with a way out, then logs an activity', async () => {
    const logSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ ...happy(), contacts_log_activity: logSpy });
    const drawer = await openDrawer('Muster AG');

    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));
    expect(await within(drawer).findByText('Noch keine Aktivität.')).toBeInTheDocument();

    await userEvent.click(within(drawer).getByRole('combobox', { name: 'Art' }));
    await userEvent.click(screen.getByRole('option', { name: 'Anruf' }));
    await userEvent.type(within(drawer).getByLabelText('Text'), 'Erstgespräch geführt.');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Erfassen' }));

    await waitFor(() => expect(logSpy).toHaveBeenCalledOnce());
    expect(logSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      contactId: 'k1',
      kind: 'call',
      body: 'Erstgespräch geführt.',
    });
  });

  it('renders the timeline newest-first with a kind label beside each glyph', async () => {
    renderContacts({
      ...happy(),
      contacts_timeline: ok({
        activities: [
          { id: 'a2', contactId: 'k1', kind: 'call', body: 'neuer', occurredAt: '2026-05-01' },
          { id: 'a1', contactId: 'k1', kind: 'note', body: 'älter', occurredAt: '2026-01-01' },
        ],
      }),
    });
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));

    const rows = await within(drawer).findAllByRole('listitem');
    // The engine sends newest-first and the surface must not re-sort it into a different story.
    expect(rows[0]).toHaveTextContent('neuer');
    expect(rows[1]).toHaveTextContent('älter');
    // Glyph AND label: the kind is legible without colour or icon recognition.
    expect(rows[0]).toHaveTextContent('Anruf');
    // P11: a de-CH day, not an ISO string.
    expect(rows[0]).toHaveTextContent('01.05.2026');
  });

  it('states inline why Erfassen is disabled on an empty body (D15)', async () => {
    renderContacts(happy());
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));

    expect(within(drawer).getByRole('button', { name: 'Erfassen' })).toBeDisabled();
    expect(
      await within(drawer).findByText('Schreib zuerst einen Text, dann kannst du die Aktivität erfassen.'),
    ).toBeInTheDocument();
  });

  it('surfaces a timeline read failure as a retryable error, not an empty timeline', async () => {
    renderContacts({ ...happy(), contacts_timeline: reject('store_busy', 503) });
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));
    expect(await within(drawer).findByRole('alert')).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument();
  });

  it('a refused timeline is the padlock with its reason, neither a failure nor an empty timeline', async () => {
    renderContacts({ ...happy(), contacts_timeline: reject('permission_denied', 403) });
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));
    expect(await within(drawer).findByRole('note')).toHaveTextContent('Kein Zugriff');
    expect(within(drawer).queryByRole('alert')).toBeNull();
  });

  it('shows the employer link on a person and the Personen section on its company', async () => {
    renderContacts(happy());
    const companyDrawer = await openDrawer('Muster AG');
    // The company lists its people rather than flattening the org structure: the employee shows up
    // under the company, named.
    expect(within(companyDrawer).getByText('Personen')).toBeInTheDocument();
    expect(within(companyDrawer).getByText('Anna Muster')).toBeInTheDocument();
    await userEvent.click(within(companyDrawer).getByRole('button', { name: 'Schliessen' }));

    const personDrawer = await openDrawer('Anna Muster');
    expect(within(personDrawer).getByText('Arbeitgeber')).toBeInTheDocument();
    expect(within(personDrawer).getByText('Muster AG')).toBeInTheDocument();
  });

  it('moves between tabs with the arrow keys, so the tablist is really a tablist', async () => {
    renderContacts(happy());
    const drawer = await openDrawer('Muster AG');
    const master = within(drawer).getByRole('tab', { name: 'Stammdaten' });
    master.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(within(drawer).getByRole('tab', { name: 'Verlauf' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('Contacts, merge (US-C00.4)', () => {
  it('needs exactly two rows and says so inline while it does not have them (D15)', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });

    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    expect(screen.getByRole('button', { name: 'Zusammenführen' })).toBeDisabled();
    expect(
      screen.getByText('Wähle genau zwei Kontakte aus, dann kannst du sie zusammenführen.'),
    ).toBeInTheDocument();
  });

  it('merges the source into the picked survivor', async () => {
    const mergeSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ ...happy(), contacts_merge: mergeSpy });
    await screen.findByRole('row', { name: 'Muster AG' });

    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));

    const modal = await screen.findByRole('dialog');
    // The first selected row is the default survivor; picking the other one flips the direction, so
    // the write must follow the RADIO and not the selection order.
    await userEvent.click(within(modal).getByRole('radio', { name: 'Muster Aktiengesellschaft' }));
    await userEvent.click(within(modal).getByRole('button', { name: 'Zusammenführen' }));

    await waitFor(() => expect(mergeSpy).toHaveBeenCalledOnce());
    expect(mergeSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws_test',
      sourceId: 'k1',
      targetId: 'k3',
    });
  });

  it('says that a head office link ended before stayed ended, and closes only when that is read', async () => {
    const merged = { headOfficeRelationsEnded: [{ contactId: 'k3', headOfficeId: 'k9', why: 'ended_before' }] };
    renderContacts({ ...happy(), contacts_merge: () => ({ status: 200, body: { ok: true, merged } }) });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Zusammenführen' }));

    expect(await screen.findByText(/Muster AG gehört zu keinem Hauptsitz mehr\. Das bleibt so/)).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Schliessen' }).at(-1) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('names the own fields in which the two said something different, and closes only when that is read (US-G00.10)', async () => {
    const def = (fieldDefId: string, key: string, name: string) => ({ fieldDefId, key, entityKind: 'contact', type: 'text', labelI18n: { 'de-CH': name }, required: false, options: null, defaultValue: null, archived: false, draft: false });
    const merged = { customFieldsNotMoved: ['fd_2', 'fd_gone'] };
    renderContacts({
      ...happy(),
      list_field_defs: ok({ fieldDefs: [def('fd_1', 'kanal', 'Kanal'), def('fd_2', 'region', 'Region')] }),
      contacts_merge: () => ({ status: 200, body: { ok: true, merged } }),
    });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Zusammenführen' }));

    // Only the field this reader can name; the one that kept nothing different is not said.
    expect(await screen.findByText('Eigene Felder, in denen beide etwas anderes sagten, behalten den Wert von Muster AG: Region.')).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Schliessen' }).at(-1) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('surfaces a merge rejection in the modal instead of closing on a failure', async () => {
    renderContacts({ ...happy(), contacts_merge: reject('target_merged') });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));

    const modal = await screen.findByRole('dialog');
    await userEvent.click(within(modal).getByRole('button', { name: 'Zusammenführen' }));
    expect(await within(modal).findByRole('alert')).toBeInTheDocument();
    expect(within(modal).getByRole('button', { name: 'Zusammenführen' })).toBeInTheDocument();
  });
});

describe('Contacts, a merge a second person must see', () => {
  it('names the prices the refused merge would move', async () => {
    const prices = [{ itemName: 'Kaffeemaschine', before: { priceMinor: 10000, currency: 'CHF' }, after: { priceMinor: 8000, currency: 'CHF' } }];
    renderContacts({ ...happy(), contacts_merge: () => ({ status: 422, body: { ok: false, error: 'price_change_needs_approval', prices } }) });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));
    const modal = await screen.findByRole('dialog');
    await userEvent.click(within(modal).getByRole('button', { name: 'Zusammenführen' }));
    expect(await within(modal).findByRole('alert')).toHaveTextContent(/Kaffeemaschine .*80\.00 statt .*100\.00/);
  });
});

describe('Contacts, anonymise (US-C00.6)', () => {
  it('requires the typed confirm word before the erasure can be triggered', async () => {
    const anonSpy = vi.fn<CannedHandler>(() => ok());
    renderContacts({ ...happy(), contacts_anonymise: anonSpy });
    const drawer = await openDrawer('Muster AG');

    await userEvent.click(within(drawer).getByRole('button', { name: 'Anonymisieren' }));
    const confirm = within(drawer).getByRole('button', { name: 'Anonymisieren' });
    expect(confirm).toBeDisabled();
    // D15: it says what is missing rather than merely refusing to work.
    expect(within(drawer).getByText(/Tippe ANONYMISIEREN genau so/)).toBeInTheDocument();
    expect(anonSpy).not.toHaveBeenCalled();

    await userEvent.type(within(drawer).getByLabelText(/Tippe ANONYMISIEREN/), 'ANONYMISIEREN');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Anonymisieren' }));

    await waitFor(() => expect(anonSpy).toHaveBeenCalledOnce());
    expect(anonSpy.mock.calls[0][0]).toMatchObject({ workspaceId: 'ws_test', contactId: 'k1' });
  });

  it('reports open_documents in place, rather than pretending the erasure happened', async () => {
    renderContacts({ ...happy(), contacts_anonymise: reject('open_documents') });
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Anonymisieren' }));
    await userEvent.type(within(drawer).getByLabelText(/Tippe ANONYMISIEREN/), 'ANONYMISIEREN');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Anonymisieren' }));
    expect(await within(drawer).findByRole('alert')).toBeInTheDocument();
  });
});

describe('Contacts, import (US-C00.5)', () => {
  it('parses a CSV header into rows, quoted commas included', () => {
    const rows = parseCsv('name,email\n"Muster, AG",a@b.ch\nZweite GmbH,c@d.ch');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: 'Muster, AG', email: 'a@b.ch' });
    expect(rows[1]).toMatchObject({ name: 'Zweite GmbH' });
  });

  it('a file with a known contact is asked before anything is created, and the page says what was done', async () => {
    const checkSpy = vi.fn<CannedHandler>(() =>
      ok({
        rows: 2,
        usual: 'review',
        known: [{ row: 1, candidates: [{ contactId: 'k1', name: 'Muster AG', archived: false, why: ['email'], differs: [] }], sameAsRows: [] }],
      }),
    );
    const importSpy = vi.fn<CannedHandler>(() =>
      ok({ created: 1, skipped: 1, duplicates: [] }),
    );
    renderContacts({ ...happy(), contacts_import_check: checkSpy, contacts_import: importSpy });
    await screen.findByRole('row', { name: 'Muster AG' });

    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));
    const modal = await screen.findByRole('dialog');
    await userEvent.upload(
      within(modal).getByLabelText('Datei wählen'),
      new File(['name,email\nNeu GmbH,neu@example.ch\nMuster AG,kontakt@muster.example'], 'kontakte.csv', { type: 'text/csv' }),
    );

    // The look wrote nothing, and the window asks.
    await within(modal).findByText('Zeile 3, gleiche E-Mail wie');
    expect(importSpy).not.toHaveBeenCalled();
    await userEvent.click(within(modal).getByRole('button', { name: 'Nicht anlegen' }));
    await userEvent.click(within(modal).getByRole('button', { name: '1 anlegen' }));

    await waitFor(() => expect(importSpy).toHaveBeenCalledOnce());
    expect(importSpy.mock.calls[0][0].rows).toHaveLength(2);
    expect(importSpy.mock.calls[0][0].resolutions).toEqual([{ row: 1, action: 'skip' }]);
    // The window closes, and the page carries the one line.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('1 angelegt, 1 nicht angelegt')).toBeInTheDocument();
  });

  it('starts with the place for a file and nothing to send', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }));
    const modal = await screen.findByRole('dialog');

    expect(within(modal).getByText('Kontakte: Datei hierher ziehen')).toBeInTheDocument();
    expect(within(modal).queryByRole('button', { name: /anlegen/ })).not.toBeInTheDocument();
  });
});

describe('Contacts, the employer picker (US-C00.1)', () => {
  it('offers companies only, so the form cannot create the rejection it would then show', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
    const dialog = await screen.findByRole('dialog');

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Art' }));
    await userEvent.click(screen.getByRole('option', { name: 'Person' }));
    // The migrated <Select> paints its list only once open, portaled to <body>: open it, then read
    // the options from the named listbox, stripping the selected row's ✓.
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Arbeitgeber' }));
    const labels = within(screen.getByRole('listbox', { name: 'Arbeitgeber' }))
      .getAllByRole('option')
      .map((o) => o.textContent?.replace('✓', '').trim());
    expect(labels).toContain('Muster AG');
    expect(labels).toContain('Muster Aktiengesellschaft');
    // The person in the fixture must NOT be offered as an employer.
    expect(labels).not.toContain('Anna Muster');
  });

  it('sends the kind and the employer link on create', async () => {
    const createSpy = vi.fn<CannedHandler>(() => ok({ contact: { id: 'new1' } }));
    renderContacts({ ...happy(), create_contact: createSpy });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
    const dialog = await screen.findByRole('dialog');

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Art' }));
    await userEvent.click(screen.getByRole('option', { name: 'Person' }));
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Bea Muster');
    await chooseOption('Arbeitgeber', 'k1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledOnce());
    expect(createSpy.mock.calls[0][0]).toMatchObject({
      kind: 'person',
      name: 'Bea Muster',
      companyContactId: 'k1',
    });
  });

  it('surfaces employer_must_be_company inline on the employer field', async () => {
    renderContacts({ ...happy(), create_contact: reject('employer_must_be_company') });
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
    const dialog = await screen.findByRole('dialog');

    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Art' }));
    await userEvent.click(screen.getByRole('option', { name: 'Person' }));
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Chris');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));

    expect(
      await within(dialog).findByText('Der Arbeitgeber muss eine Firma sein.'),
    ).toBeInTheDocument();
  });
});

describe('Contacts, C00 accessibility', () => {
  it('has no axe violations with the detail drawer OPEN and settled', async () => {
    const { container } = renderContacts(happy());
    await settled(container, 'Muster AG');
    await openDrawer('Muster AG');
    await settled(container, 'Segmente');

    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });

  it('has no axe violations on the Verlauf tab with a rendered timeline', async () => {
    const { container } = renderContacts({
      ...happy(),
      contacts_timeline: ok({
        activities: [{ id: 'a1', contactId: 'k1', kind: 'meeting', body: 'Termin', occurredAt: '2026-04-02' }],
      }),
    });
    await settled(container, 'Muster AG');
    const drawer = await openDrawer('Muster AG');
    await userEvent.click(within(drawer).getByRole('tab', { name: 'Verlauf' }));
    await settled(container, 'Termin');

    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });

  it('has no axe violations with the merge modal OPEN and settled', async () => {
    const { container } = renderContacts(happy());
    await settled(container, 'Muster AG');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));
    await screen.findByRole('dialog');
    await settled(container, 'Welcher Kontakt bleibt?');

    const results = await axe(container, {
      rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });
});

describe('Contacts, the shared table (D311)', () => {
  const names = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('th')?.textContent);

  it('sorts by a head and filters by a funnel over every row', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    expect(names()).toEqual(['Muster AG', 'Anna Muster', 'Muster Aktiengesellschaft']);
    await userEvent.click(screen.getByRole('button', { name: /^Name/ }));
    expect(names()).toEqual(['Anna Muster', 'Muster AG', 'Muster Aktiengesellschaft']);
    await funnel('QR', 'QR-bereit');
    expect(names()).toEqual(['Muster AG']);
  });

  it('offers the first ticked contact as the one that stays, whatever the list is sorted by', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('button', { name: /^Name/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster Aktiengesellschaft für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zusammenführen' }));
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getByRole('radio', { name: 'Muster Aktiengesellschaft' })).toBeChecked();
  });

  it('merges only ticked rows that a filter leaves, and says how many are hidden', async () => {
    renderContacts(happy());
    await screen.findByRole('row', { name: 'Muster AG' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Muster AG für das Zusammenführen auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Anna Muster für das Zusammenführen auswählen' }));
    const merge = screen.getByRole('button', { name: 'Zusammenführen' });
    expect(merge).toBeEnabled();
    await funnel('Typ', 'Kunde, Firma');
    expect(screen.getByRole('button', { name: 'Zusammenführen' })).toBeDisabled();
    expect(screen.getByText(/1 ausgewählt, ausgeblendet/)).toBeInTheDocument();
  });

  it('a new contact is seen although a filter of the heads would hide it', async () => {
    let made = false;
    const person = { id: 'k9', partyRole: 'customer', kind: 'company', name: 'Neue Beispiel AG', address: null, segments: [], roles: [] };
    renderContacts({
      ...happy(),
      list_contacts: () => ok({ contacts: made ? [...CRM_CONTACTS, person] : CRM_CONTACTS }),
      create_contact: () => {
        made = true;
        return ok({ contact: person });
      },
    });
    await screen.findByRole('row', { name: 'Muster AG' });
    await funnel('QR', 'QR-bereit');
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Kontakt' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Neue Beispiel AG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByRole('row', { name: 'Neue Beispiel AG' })).toBeInTheDocument();
  });
});
