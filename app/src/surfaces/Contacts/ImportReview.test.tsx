/**
 * The contact import window as the owner picked it (25.12.2026, «Liste daneben», the options page
 * `docs/planning/artifacts/import-doppelte-options.html`): its states, what it asks, what it says in the foot, what it
 * sends, and that it closes with one line for the page. Invented data throughout.
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { ImportModal, TEMPLATE_ROWS, parseCsvLines, toContactRows } from './ImportModal';

type Handler = (input: Record<string, unknown>) => RestResponse;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const FILE = [
  'name,email,plz,ort,strasse',
  'Neu GmbH,neu@example.ch,3000,Bern,Hauptgasse',
  'Bäckerei Sommer,info@sommer.example,8400,Winterthur,Neuwiesenstrasse',
  'Alt AG,alt@example.ch,4051,Basel,Rheingasse',
  'Bäckerei Sommer,zwei@sommer.example,8400,Winterthur,Neuwiesenstrasse',
].join('\n');

const LOOK = {
  rows: 4,
  usual: 'review',
  known: [
    {
      row: 1,
      candidates: [
        {
          contactId: 'c_sommer',
          name: 'Bäckerei Sommer',
          archived: false,
          why: ['email', 'name_zip'],
          differs: [{ field: 'address.street', file: 'Neuwiesenstrasse', known: 'Marktgasse' }],
          email: 'info@sommer.example',
          zip: '8400',
          city: 'Oberwinterthur',
          vatNumber: null,
          partyRole: 'customer',
          lastInvoiceDate: '2026-11-12',
        },
      ],
      sameAsRows: [],
    },
    { row: 2, candidates: [{ contactId: 'c_alt', name: 'Alt AG', archived: true, why: ['email'], differs: [], email: 'alt@example.ch', zip: '4051', city: 'Basel', vatNumber: null, partyRole: 'vendor', lastInvoiceDate: null }], sameAsRows: [] },
    { row: 3, candidates: [], sameAsRows: [{ row: 1, why: ['name_zip'] }] },
  ],
};

interface Opened {
  calls: { action: string; input: Record<string, unknown> }[];
  onImported: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
  onSay: ReturnType<typeof vi.fn>;
}

function open(handlers: Record<string, Handler>, look: Record<string, unknown> | RestResponse | Promise<RestResponse> | (() => Promise<RestResponse>) = LOOK, may = true): Opened {
  const calls: Opened['calls'] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    if (action === 'contacts_import_check' && typeof look === 'function') return look();
    if (action === 'contacts_import_check') return look instanceof Promise ? look : 'status' in look ? (look as RestResponse) : ok(look as Record<string, unknown>);
    const handler = handlers[action];
    return handler === undefined ? { status: 404, body: { ok: false, error: 'unknown_action' } } : handler(input);
  };
  const onImported = vi.fn();
  const onClose = vi.fn();
  const onSay = vi.fn();
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: () => may }}>
          <ImportModal workspaceId="ws_test" onClose={onClose} onImported={onImported} onSay={onSay} />
        </CapabilitiesContext.Provider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls, onImported, onClose, onSay };
}

/** Choose a file in the drop zone, as a person does. */
async function choose(text = FILE, name = 'kontakte.csv') {
  const modal = await screen.findByRole('dialog');
  await userEvent.upload(within(modal).getByLabelText('Datei wählen'), new File([text], name, { type: 'text/csv' }));
  return modal;
}

const sent = (calls: Opened['calls'], action: string) => calls.filter((call) => call.action === action).map((call) => call.input);
const card = async (modal: HTMLElement, name: string) => (await within(modal).findAllByRole('group', { name }))[0] as HTMLElement;
const row = (modal: HTMLElement, name: RegExp) => within(modal).getByRole('row', { name });

describe('the import window: its states', () => {
  it('no file yet: the drop zone with «Datei wählen» and «Vorlage», no file name, no foot and no view switch', async () => {
    const { onSay } = open({});
    const modal = await screen.findByRole('dialog', { name: 'Kontakte importieren' });
    expect(within(modal).getByText('Kontakte: Datei hierher ziehen')).toBeInTheDocument();
    expect(within(modal).getByLabelText('Datei wählen')).toBeInTheDocument();
    expect(within(modal).queryByRole('textbox')).toBeNull();
    expect(within(modal).queryByRole('button', { name: 'Andere Datei' })).toBeNull();
    expect(within(modal).queryByRole('button', { name: 'Abbrechen' })).toBeNull();
    expect(within(modal).queryByRole('button', { name: 'Ansicht' })).toBeNull();
    expect(modal.querySelector('.modal-foot')).toBeNull();
    await userEvent.click(within(modal).getByRole('button', { name: 'Vorlage' }));
    expect(onSay).toHaveBeenCalledWith('Vorlage gespeichert: kontakte_vorlage.csv');
  });

  it('the template is invented, and the window reads it back as it wrote it', () => {
    const text = '\uFEFF' + TEMPLATE_ROWS.map((r) => r.join(';')).join('\r\n') + '\r\n';
    const { rows, lines } = parseCsvLines(text);
    expect(lines).toEqual([2, 3, 4]);
    const [first] = toContactRows(rows);
    expect(first).toMatchObject({ name: 'Muster AG', partyRole: 'customer', kind: 'company', email: 'info@muster.example', paymentTermsDays: 30, address: { zip: '8999', city: 'Probedorf' } });
    for (const r of rows) expect(r.email ?? 'x.example').toMatch(/\.example$/);
  });

  it('reading: the file name, «wird gelesen», a way out in the foot; «Abbrechen» reads nothing and says so', async () => {
    let looks = 0;
    const { onSay } = open({}, () => {
      looks += 1;
      return new Promise<RestResponse>(() => {});
    });
    const modal = await choose(FILE, 'kontakte_dezember.csv');
    await waitFor(() => expect(looks).toBe(1));
    expect(await within(modal).findByText('kontakte_dezember.csv wird gelesen')).toBeInTheDocument();
    expect(within(modal).getByText('kontakte_dezember.csv')).toBeInTheDocument();
    await userEvent.click(within(modal).getByRole('button', { name: 'Abbrechen' }));
    expect(onSay).toHaveBeenCalledWith('Abgebrochen, nichts gelesen', 'info');
    expect(within(modal).getByText('Kontakte: Datei hierher ziehen')).toBeInTheDocument();
  });

  it('an error in a row: the refusal in the file\'s own line, «Andere Datei» and «Meldung kopieren», no foot', async () => {
    const gaps = ['name,zahlungsfrist', 'Neu GmbH,30', '', 'Falsch AG,dreissig'].join('\n');
    open({}, { status: 422, body: { ok: false, error: 'invalid_import_row', row: 1, field: 'paymentTermsDays', value: 'dreissig', min: 0, max: 365 } });
    const modal = await choose(gaps);
    const alert = await within(modal).findByRole('alert');
    expect(within(alert).getByText('Zeile 4, Zahlungsfrist: «dreissig» ist keine Zahl von 0 bis 365. Es kam kein Kontakt herein.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Meldung kopieren' })).toBeInTheDocument();
    expect(modal.querySelector('.modal-foot')).toBeNull();
    await userEvent.click(within(alert).getByRole('button', { name: 'Andere Datei' }));
    expect(within(modal).getByText('Kontakte: Datei hierher ziehen')).toBeInTheDocument();
  });

  it('nothing doubtful: nothing is imported at once; the table and «N anlegen», then one import without resolutions', async () => {
    const { calls, onImported, onClose, onSay } = open({ contacts_import: () => ok({ created: 4 }) }, { rows: 4, usual: 'review', known: [] });
    const modal = await choose();
    const main = await within(modal).findByRole('button', { name: '4 anlegen' });
    expect(sent(calls, 'contacts_import')).toHaveLength(0);
    expect(within(modal).queryByRole('region', { name: 'Bekannt?' })).toBeNull();
    expect(within(row(modal, /Neu GmbH/)).getByText('neu')).toBeInTheDocument();
    for (const head of ['Zeile', 'Name', 'E-Mail', 'Ort', 'Beim Import']) expect(within(modal).getByRole('columnheader', { name: head })).toBeInTheDocument();
    expect(within(row(modal, /Neu GmbH/)).getByText('3000 Bern')).toBeInTheDocument();
    await userEvent.click(main);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(sent(calls, 'contacts_import')[0].resolutions).toBeUndefined();
    expect(onImported).toHaveBeenCalledOnce();
    expect(onSay).toHaveBeenCalledWith('4 angelegt');
  });

  it('the company creates them anyway: the table alone, the row says whom it resembles, every doubtful row is sent as import', async () => {
    const { calls, onSay } = open({ contacts_import: () => ok({ created: 4, importedAnyway: [{ row: 1 }, { row: 2 }, { row: 3 }] }) }, { ...LOOK, usual: 'import' });
    const modal = await choose();
    const main = await within(modal).findByRole('button', { name: '4 anlegen' });
    expect(within(modal).queryByRole('region', { name: 'Bekannt?' })).toBeNull();
    expect(within(row(modal, /Alt AG/)).getByText('neu, ähnlich wie Alt AG')).toBeInTheDocument();
    expect(within(row(modal, /zwei@sommer/)).getByText('neu, ähnlich wie Zeile 3')).toBeInTheDocument();
    expect(within(modal).queryByText(/offen/)).toBeNull();
    await userEvent.click(main);
    await waitFor(() => expect(sent(calls, 'contacts_import')).toHaveLength(1));
    expect((sent(calls, 'contacts_import')[0].resolutions as { action: string }[]).map((r) => r.action)).toEqual(['import', 'import', 'import']);
    await waitFor(() => expect(onSay).toHaveBeenCalledWith('4 angelegt'));
  });

  it('no rights: the main button is held with its cause, the answers cannot be given, nothing is sent', async () => {
    const { calls } = open({ contacts_import: () => ok({ created: 1 }) }, LOOK, false);
    const modal = await choose();
    const main = await within(modal).findByRole('button', { name: '1 anlegen' });
    expect(main).toHaveAttribute('aria-disabled', 'true');
    expect(main).toHaveAccessibleDescription('Dein Zugriff erlaubt kein Importieren. Eine Person mit Adminrechten kann ihn geben');
    expect(within(modal).queryByRole('group', { name: 'Alle 3' })).toBeNull();
    const sommer = await card(modal, 'Bäckerei Sommer');
    const skip = within(sommer).getAllByRole('button', { name: 'Nicht anlegen' })[0] as HTMLElement;
    expect(skip).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(skip);
    expect(skip).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(main);
    expect(sent(calls, 'contacts_import')).toHaveLength(0);
  });

  it('pasted CSV text is read like a file, under a neutral name', async () => {
    open({});
    const modal = await screen.findByRole('dialog');
    fireEvent.paste(modal, { clipboardData: { getData: () => FILE, files: [] } });
    expect(await within(modal).findByText('Eingefügter Text')).toBeInTheDocument();
    expect(await card(modal, 'Bäckerei Sommer')).toBeInTheDocument();
  });

  it('«Andere Datei» in the head goes back to the drop zone and forgets the answers', async () => {
    open({});
    const modal = await choose();
    await userEvent.click(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Nicht anlegen' }));
    await userEvent.click(within(modal).getByRole('button', { name: 'Andere Datei' }));
    expect(within(modal).getByText('Kontakte: Datei hierher ziehen')).toBeInTheDocument();
    await choose();
    expect(await within(modal).findByText('3 offen, ohne Antwort nicht angelegt')).toBeInTheDocument();
  });
});

describe('the import window: the list beside', () => {
  it('a card names the row, why it looks known and the known contact; the foot says what is open', async () => {
    open({});
    const modal = await choose(FILE, 'kontakte_dezember.csv');
    const sommer = await card(modal, 'Bäckerei Sommer');
    expect(within(modal).getByText('kontakte_dezember.csv')).toBeInTheDocument();
    expect(within(sommer).getByText('Zeile 3, gleiche E-Mail, gleicher Name, gleiche PLZ wie')).toBeInTheDocument();
    expect(within(sommer).getByRole('button', { name: 'Bäckerei Sommer' })).toHaveAttribute('aria-expanded', 'false');
    // The second row of the same file that is the same party is said as a line of the file.
    const twins = within(modal).getAllByRole('group', { name: 'Bäckerei Sommer' });
    expect(within(twins[1] as HTMLElement).getByText('Zeile 5, gleicher Name, gleiche PLZ wie')).toBeInTheDocument();
    expect(within(twins[1] as HTMLElement).getByRole('button', { name: 'Bäckerei Sommer, Zeile 3' })).toBeInTheDocument();
    expect(within(row(modal, /Neu GmbH/)).getByText('neu')).toBeInTheDocument();
    expect(within(row(modal, /Alt AG/)).getByText('bekannt?')).toBeInTheDocument();
    expect(within(modal).getByText('3 offen, ohne Antwort nicht angelegt')).toBeInTheDocument();
    expect(within(modal).getByRole('button', { name: '1 anlegen' })).toBeInTheDocument();
    // The foot holds the words and the one act, no «Abbrechen».
    expect(within(modal).queryByRole('button', { name: 'Abbrechen' })).toBeNull();
  });

  it('the known contact unfolds its facts, what differs from the file in bold, and its row of the file is marked', async () => {
    open({});
    const modal = await choose();
    const sommer = await card(modal, 'Bäckerei Sommer');
    expect(within(sommer).queryByText('Stand')).toBeNull();
    await userEvent.click(within(sommer).getByRole('button', { name: 'Bäckerei Sommer' }));
    expect(within(sommer).getByText('info@sommer.example')).not.toHaveClass('ct-imp-differs');
    expect(within(sommer).getByText('8400 Oberwinterthur')).toHaveClass('ct-imp-differs');
    expect(within(sommer).getByText('Kunde, letzte Rechnung 12.11.2026')).toBeInTheDocument();
    expect(row(modal, /info@sommer/)).toHaveClass('ct-imp-hit');
    expect(row(modal, /Neu GmbH/)).not.toHaveClass('ct-imp-hit');
    await userEvent.click(within(sommer).getByRole('button', { name: 'Bäckerei Sommer' }));
    expect(within(sommer).queryByText('Stand')).toBeNull();
  });

  it('an archived contact says so under its name, and offers «Wiederherstellen» first; no other card does', async () => {
    open({});
    const modal = await choose();
    const alt = await card(modal, 'Alt AG');
    expect(within(alt).getByText('Lieferant, archiviert')).toBeInTheDocument();
    const acts = within(alt).getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed')).map((b) => b.getAttribute('aria-label'));
    expect(acts).toEqual(['Wiederherstellen', 'Nicht anlegen', 'Trotzdem anlegen']);
    expect(within(await card(modal, 'Bäckerei Sommer')).queryByRole('button', { name: 'Wiederherstellen' })).toBeNull();
  });

  it('an answered card folds to a line; a click reopens it with the answer pressed, a second press takes the answer back', async () => {
    open({});
    const modal = await choose();
    await userEvent.click(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Nicht anlegen' }));
    expect(within(modal).queryByRole('group', { name: 'Alt AG' })).toBeNull();
    const line = within(modal).getByRole('button', { name: /Alt AG\s*nicht anlegen/ });
    expect(line).toHaveAccessibleDescription('Antwort ändern');
    expect(within(row(modal, /Alt AG/)).getByText('nicht anlegen')).toBeInTheDocument();
    expect(within(modal).getByText('1 nicht anlegen')).toBeInTheDocument();
    expect(within(modal).getByText('2 offen, ohne Antwort nicht angelegt')).toBeInTheDocument();

    await userEvent.click(line);
    const again = await card(modal, 'Alt AG');
    expect(row(modal, /Alt AG/)).toHaveClass('ct-imp-hit');
    const pressed = within(again).getByRole('button', { name: 'Nicht anlegen' });
    expect(pressed).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(pressed);
    expect(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Nicht anlegen' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(modal).getByText('3 offen, ohne Antwort nicht angelegt')).toBeInTheDocument();
  });

  it('«Alle N» answers every open card at once, and «Alle N wieder offen» takes all answers back', async () => {
    open({});
    const modal = await choose();
    await userEvent.click(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Wiederherstellen' }));
    const bar = within(modal).getByRole('group', { name: 'Alle 2' });
    await userEvent.click(within(bar).getByRole('button', { name: 'Alle trotzdem anlegen' }));
    // The answer already given stays; the two open ones are created.
    expect(within(modal).getByRole('button', { name: /Alt AG\s*wiederherstellen/ })).toBeInTheDocument();
    expect(within(modal).getAllByRole('button', { name: /Bäckerei Sommer\s*anlegen/ })).toHaveLength(2);
    expect(within(modal).getByText('3 anlegen, 1 wiederherstellen')).toBeInTheDocument();
    expect(within(modal).queryByText(/offen, ohne Antwort/)).toBeNull();
    expect(within(modal).getByRole('button', { name: '4 übernehmen' })).toBeInTheDocument();

    await userEvent.click(within(modal).getByRole('button', { name: 'Alle 3 wieder offen' }));
    expect(within(modal).getByRole('group', { name: 'Alle 3' })).toBeInTheDocument();
    await userEvent.click(within(within(modal).getByRole('group', { name: 'Alle 3' })).getByRole('button', { name: 'Alle nicht anlegen' }));
    expect(within(modal).getByText('3 nicht anlegen')).toBeInTheDocument();
    expect(within(modal).getByRole('button', { name: '1 anlegen' })).toBeInTheDocument();
  });

  it('with nothing to create the main button is held and says why', async () => {
    const { calls } = open({ contacts_import: () => ok({ created: 0 }) }, { rows: 1, usual: 'review', known: [{ row: 0, candidates: [{ contactId: 'c_neu', name: 'Neu GmbH', archived: false, why: ['email'], differs: [] }], sameAsRows: [] }] });
    const modal = await choose(['name,email', 'Neu GmbH,neu@example.ch'].join('\n'));
    const main = await within(modal).findByRole('button', { name: '0 anlegen' });
    expect(main).toHaveAttribute('aria-disabled', 'true');
    expect(main).toHaveAccessibleDescription('Keine Zeile zum Anlegen');
    // One doubtful row alone has no bar for all.
    expect(within(modal).queryByRole('group', { name: 'Alle 1' })).toBeNull();
    await userEvent.click(main);
    expect(sent(calls, 'contacts_import')).toHaveLength(0);
  });

  it('more than twelve doubtful rows: twelve cards, then «12 von N, alle zeigen»; the file shows forty rows, then more', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `Muster ${String(i + 1).padStart(2, '0')} AG`);
    const text = ['name,email', ...names.map((n, i) => `${n},m${i}@muster.example`)].join('\n');
    const known = names.slice(0, 15).map((n, i) => ({ row: i, candidates: [{ contactId: `c_${i}`, name: n, archived: false, why: ['email'], differs: [] }], sameAsRows: [] }));
    open({}, { rows: 50, usual: 'review', known });
    const modal = await choose(text);
    await card(modal, 'Muster 01 AG');
    expect(within(modal).getAllByRole('group', { name: /^Muster \d\d AG$/ })).toHaveLength(12);
    await userEvent.click(within(modal).getByRole('button', { name: '12 von 15, alle zeigen' }));
    expect(within(modal).getAllByRole('group', { name: /^Muster \d\d AG$/ })).toHaveLength(15);
    expect(within(modal).queryByRole('row', { name: /Muster 41 AG/ })).toBeNull();
    await userEvent.click(within(modal).getByRole('button', { name: '40 von 50, mehr zeigen' }));
    expect(within(modal).getByRole('row', { name: /Muster 41 AG/ })).toBeInTheDocument();
    expect(within(modal).queryByRole('button', { name: /mehr zeigen/ })).toBeNull();
  });

  it('a blank line in the file still counts: the line named is the line the person sees', async () => {
    const gaps = ['name,email', '', 'Neu GmbH,neu@example.ch', '', '', 'Alt AG,alt@example.ch'].join('\n');
    open({}, { rows: 2, usual: 'review', known: [{ row: 1, candidates: [{ contactId: 'c_alt', name: 'Alt AG', archived: false, why: ['email'], differs: [] }], sameAsRows: [] }] });
    const modal = await choose(gaps);
    expect(within(await card(modal, 'Alt AG')).getByText('Zeile 6, gleiche E-Mail wie')).toBeInTheDocument();
    expect(within(row(modal, /Neu GmbH/)).getByText('3')).toBeInTheDocument();
  });

  it('a file a Swiss spreadsheet saved (semicolons, a byte order mark) is read the same', () => {
    const { rows } = parseCsvLines('\uFEFFname;email;ort\r\n"Muster; Söhne AG";info@muster.example;Probedorf\r\n');
    expect(rows).toEqual([{ name: 'Muster; Söhne AG', email: 'info@muster.example', ort: 'Probedorf' }]);
  });
});

describe('the import window: what it sends, and how it ends', () => {
  it('one import with an answer for every doubtful row (said, else not created); then it closes and the page says what happened', async () => {
    const { calls, onClose, onSay, onImported } = open({ contacts_import: () => ok({ created: 2, skipped: 2, duplicates: [] }) });
    const modal = await choose();
    await userEvent.click(within((await within(modal).findAllByRole('group', { name: 'Bäckerei Sommer' }))[0] as HTMLElement).getByRole('button', { name: 'Trotzdem anlegen' }));
    expect(within(modal).getByText('2 offen, ohne Antwort nicht angelegt')).toBeInTheDocument();
    await userEvent.click(within(modal).getByRole('button', { name: '2 anlegen' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(sent(calls, 'contacts_import')).toHaveLength(1);
    const [input] = sent(calls, 'contacts_import');
    expect(input.rows).toHaveLength(4);
    expect(input.resolutions).toEqual([
      { row: 1, action: 'import' },
      { row: 2, action: 'skip' },
      { row: 3, action: 'skip' },
    ]);
    expect(onSay).toHaveBeenCalledWith('2 angelegt, 2 nicht angelegt');
    expect(onImported).toHaveBeenCalledOnce();
  });

  it('an archived contact is brought back first instead of made twice, and the line counts it', async () => {
    const { calls, onSay } = open({ unarchive_contact: () => ok({}), contacts_import: () => ok({ created: 1, skipped: 3, duplicates: [] }) });
    const modal = await choose();
    await userEvent.click(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Wiederherstellen' }));
    expect(within(modal).getByText('1 anlegen, 1 wiederherstellen')).toBeInTheDocument();
    await userEvent.click(within(modal).getByRole('button', { name: '2 übernehmen' }));
    await waitFor(() => expect(sent(calls, 'contacts_import')).toHaveLength(1));
    expect(sent(calls, 'unarchive_contact')).toEqual([{ workspaceId: 'ws_test', contactId: 'c_alt' }]);
    expect(calls.map((c) => c.action).filter((a) => a !== 'contacts_import_check')).toEqual(['unarchive_contact', 'contacts_import']);
    expect((sent(calls, 'contacts_import')[0].resolutions as { row: number; action: string }[])[1]).toEqual({ row: 2, action: 'skip' });
    await waitFor(() => expect(onSay).toHaveBeenCalledWith('1 angelegt, 1 wiederhergestellt, 2 nicht angelegt'));
  });

  it('a row the engine held by itself (known only since the look) is counted as not created', async () => {
    const { onSay } = open({ contacts_import: () => ok({ created: 0, skipped: 4, duplicates: [{ row: 0, candidateIds: ['c_new'] }] }) });
    const modal = await choose();
    await userEvent.click(await within(modal).findByRole('button', { name: '1 anlegen' }));
    await waitFor(() => expect(onSay).toHaveBeenCalledWith('0 angelegt, 4 nicht angelegt'));
  });

  it('a refused bringing back stops before the import; the window stays and shows the refusal', async () => {
    const { calls, onClose, onSay } = open({
      unarchive_contact: () => ({ status: 403, body: { ok: false, error: 'permission_denied', capability: 'manage_master_data' } }),
      contacts_import: () => ok({ created: 1 }),
    });
    const modal = await choose();
    await userEvent.click(within(await card(modal, 'Alt AG')).getByRole('button', { name: 'Wiederherstellen' }));
    await userEvent.click(within(modal).getByRole('button', { name: '2 übernehmen' }));
    await within(modal).findByRole('alert');
    expect(sent(calls, 'contacts_import')).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSay).not.toHaveBeenCalled();
  });

  it('a second press after a lost answer sends the same key', async () => {
    let n = 0;
    const { calls, onClose } = open({ contacts_import: () => (++n === 1 ? { status: 503, body: { ok: false, error: 'transport_error' } } : ok({ created: 1 })) });
    const modal = await choose();
    await userEvent.click(await within(modal).findByRole('button', { name: '1 anlegen' }));
    await within(modal).findByRole('alert');
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(within(modal).getByRole('button', { name: '1 anlegen' }));
    await waitFor(() => expect(sent(calls, 'contacts_import')).toHaveLength(2));
    const [first, second] = sent(calls, 'contacts_import');
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
  });

  it('a refusal the engine gave is asked afresh on the next press, under a new key', async () => {
    let n = 0;
    const { calls } = open({ contacts_import: () => (++n === 1 ? { status: 403, body: { ok: false, error: 'permission_denied', capability: 'manage_master_data' } } : ok({ created: 1 })) });
    const modal = await choose();
    await userEvent.click(await within(modal).findByRole('button', { name: '1 anlegen' }));
    await within(modal).findByRole('alert');
    await userEvent.click(within(modal).getByRole('button', { name: '1 anlegen' }));
    await waitFor(() => expect(sent(calls, 'contacts_import')).toHaveLength(2));
    const [first, second] = sent(calls, 'contacts_import');
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });
});

describe('the import window: how it is left', () => {
  it('a press beside it never closes it; Escape closes it only while no answer was given; the cross always does', async () => {
    const { onClose } = open({});
    const modal = await choose();
    const first = await card(modal, 'Bäckerei Sommer');
    await userEvent.click(modal.parentElement as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(within(first).getByRole('button', { name: 'Trotzdem anlegen' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(within(modal).getByRole('button', { name: 'Schliessen' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('Escape closes it before the first answer', async () => {
    const { onClose } = open({});
    const modal = await choose();
    await card(modal, 'Bäckerei Sommer');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('«Andere Datei» in the head carries the arrow of «Datei wählen»', async () => {
    open({});
    const modal = await screen.findByRole('dialog');
    const drawn = (el: Element | null | undefined) => el?.querySelector('svg')?.innerHTML;
    const chooseFile = drawn(modal.querySelector('.ct-imp-drop'));
    await choose();
    expect(drawn(await within(modal).findByRole('button', { name: 'Andere Datei' }))).toBe(chooseFile);
  });
});

describe('a row that looks like several', () => {
  const like = (contactId: string, name: string, why: string[], archived = false) => ({ contactId, name, archived, why, differs: [], email: null, zip: null, city: null, vatNumber: null, partyRole: 'customer', lastInvoiceDate: null });
  const several = {
    rows: 4,
    usual: 'review',
    known: [{ row: 1, candidates: [like('c_name', 'Namensgleich AG', ['name_zip']), like('c_mail', 'Mailgleich AG', ['email'], true), like('c_uid', 'Nummerngleich AG', ['uid', 'name_zip'], true)], sameAsRows: [{ row: 0, why: ['uid'] }] }],
  };

  it('the card names one: the company number before the e-mail before the name, and «Wiederherstellen» brings back that one', async () => {
    const { calls } = open({ unarchive_contact: () => ok({}), contacts_import: () => ok({ created: 3, skipped: 1, duplicates: [] }) }, several);
    const modal = await choose();
    const asked = await card(modal, 'Bäckerei Sommer');
    expect(within(asked).getByText('Nummerngleich AG')).toBeInTheDocument();
    expect(within(asked).queryByText('Mailgleich AG')).toBeNull();
    expect(within(asked).queryByText('Namensgleich AG')).toBeNull();
    expect(asked.querySelectorAll('.ct-imp-like')).toHaveLength(1);
    await userEvent.click(within(asked).getByRole('button', { name: 'Wiederherstellen' }));
    await userEvent.click(within(modal).getByRole('button', { name: '4 übernehmen' }));
    await waitFor(() => expect(sent(calls, 'unarchive_contact')).toEqual([{ workspaceId: 'ws_test', contactId: 'c_uid' }]));
  });

  it('an archived one behind the named one is not offered to be brought back', async () => {
    open({}, { ...several, known: [{ row: 1, candidates: [like('c_mail', 'Mailgleich AG', ['email']), like('c_name', 'Namensgleich AG', ['name_zip'], true)], sameAsRows: [] }] });
    const asked = await card(await choose(), 'Bäckerei Sommer');
    expect(within(asked).getByText('Mailgleich AG')).toBeInTheDocument();
    expect(within(asked).queryByRole('button', { name: 'Wiederherstellen' })).toBeNull();
  });
});
