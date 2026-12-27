/**
 * THE AGENT OF EVERY PAGE (round 2412-3, the owner's picks of 24.12.2026): the panel at the edge, one line on top, all
 * explanations in the agent. Invented data. The engine is a stand-in that answers `delivery_status` and the preferences.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConceptTerm, termHanded } from '../../components/ConceptTerm';
import { DataTable } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { HelpHint } from '../../components/HelpHint';
import { IconButton } from '../../components/IconButton';
import { PageExplain } from '../../components/PageExplain';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp, pageHelpHanded } from '../../components/SurfaceHelp';
import { DockedPanel, usePanel } from '../../components/workspace/DockedPanel';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { CONCEPTS, conceptByKey, surfaceHelp } from '../../lib/guidance';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { WorkspaceProvider } from '../workspace';
import { PageAgent } from './AgentButton';
import { AgentDock } from './AgentDock';
import { agentAppAddress, appOfAgent, connectedAgent, openOrCopy } from './agentApp';
import { AgentProvider, useAgentAsk, useAgentSees, useAgentSource, type AgentSource } from './store';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let agentConnected = false;
let agentName: string | null = 'claude-ai';
const transport: Transport = async (action) => ({ status: 200, body: action === 'delivery_status' ? { ok: true, agent: agentConnected ? { client: agentName, lastSeenAt: '2026-12-24T10:00:00Z', made: [] } : null } : { ok: true } }) as unknown as RestResponse;

function frame(page: ReactNode, prefs: Record<string, PrefValue> = {}, dock = true) {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws-muster">
          <PrefsProvider store={store}>
            <MemoryRouter>
              <AgentProvider dock={dock}>
                <main>{page}</main>
                {dock ? <AgentDock /> : null}
              </AgentProvider>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const panel = () => screen.getByRole('complementary', { name: 'Agent' });
const openAgent = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Agent' }));
  return panel();
};
/** The names of the line on top, without the words of a cross. */
const sees = () => within(within(panel()).getByRole('list', { name: 'Was der Agent sieht' })).getAllByRole('listitem').map((x) => x.querySelector('.wsp-cut')!.textContent);
const chips = () => within(panel()).queryAllByRole('button', { name: /\?$/ }).map((b) => b.textContent);

function Invoice() {
  return (
    <>
      <SurfaceHeader title="Rechnung R-2026-0026" back={{ path: '/documents', label: 'Belege' }} record={{ lead: null, name: 'heading' }} />
      <p>
        <span>Zahlungsfrist</span>
        <IconButton icon="info" small context="Vom Kunden. Ohne eigene Frist gilt die Standardfrist der Firma." />
      </p>
      <p>
        Verzugszins
        <HelpHint label="Hilfe zu Verzugszins" title="Verzugszins" body="Von Gesetzes wegen 5 % pro Jahr, laut Vertrag auch mehr." articles={['OR Art. 104']} />
      </p>
      <IconButton icon="info" small name="Gesperrt" context="Die Periode April 2026 ist abgeschlossen." />
      <IconButton icon="download" context="PDF herunterladen" onClick={() => undefined} />
    </>
  );
}

describe('the panel at the edge', () => {
  it('has one button, last in the head of a page, that opens and closes the panel', async () => {
    frame(<SurfaceHeader title="Offene Posten" settingsHref="/settings" actions={<button type="button">Neu</button>} />);
    const head = screen.getByRole('banner');
    const buttons = within(head).getAllByRole('button');
    expect(buttons.at(-1)).toHaveAccessibleName('Agent');
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
    await openAgent();
    expect(buttons.at(-1)).toHaveAttribute('aria-expanded', 'true');
    expect(within(panel()).getByRole('textbox', { name: 'Frage' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
    await waitFor(() => expect(buttons.at(-1)).toHaveFocus());
  });

  it('stands on a page whose head has no other act', () => {
    frame(<SurfaceHeader title="Kontakte" />);
    expect(screen.getByRole('button', { name: 'Agent' })).toBeInTheDocument();
  });

  it('is not there where the person switched it off, and the marks stay on the page', () => {
    frame(<Invoice />, { 'agent.page_button': false });
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hilfe zu Verzugszins' })).toBeInTheDocument();
  });

  it('draws nothing outside a frame: a page mounted alone keeps its marks', () => {
    render(
      <I18nProvider>
        <MemoryRouter>
          <Invoice />
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hilfe zu Verzugszins' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Info' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Gesperrt' })).toBeInTheDocument();
  });

  it('closes a panel of the page, and a panel of the page closes it (one at a time)', async () => {
    function Page() {
      const p = usePanel();
      return (
        <>
          <SurfaceHeader title="Artikel" actions={<button type="button" onClick={() => p.toggle('fields')}>Felder</button>} />
          {p.id === 'fields' ? (
            <DockedPanel title="Felder" onClose={p.close}>
              <p>Feldliste</p>
            </DockedPanel>
          ) : null}
        </>
      );
    }
    frame(<Page />);
    await userEvent.click(screen.getByRole('button', { name: 'Felder' }));
    expect(screen.getByRole('complementary', { name: 'Felder' })).toBeInTheDocument();
    await openAgent();
    expect(screen.queryByRole('complementary', { name: 'Felder' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Felder' }));
    expect(screen.getByRole('complementary', { name: 'Felder' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
  });
});

describe('one line on top', () => {
  it('names the page and the record, and a cross takes the record away until another one is open', async () => {
    function Page() {
      const [n, setN] = useState(26);
      return (
        <>
          <SurfaceHeader title={`Rechnung R-2026-00${n}`} back={{ path: '/documents', label: 'Belege' }} record={{ lead: null, name: 'heading' }} actions={<button type="button" onClick={() => setN(27)}>Nächste</button>} />
        </>
      );
    }
    frame(<Page />);
    await openAgent();
    expect(sees()).toEqual(['Belege', 'Rechnung R-2026-0026']);
    // The page itself has no cross.
    expect(within(panel()).queryByRole('button', { name: 'Belege weglassen' })).toBeNull();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Rechnung R-2026-0026 weglassen' }));
    expect(sees()).toEqual(['Belege']);
    await userEvent.click(screen.getByRole('button', { name: 'Nächste' }));
    await waitFor(() => expect(sees()).toEqual(['Belege', 'Rechnung R-2026-0027']));
  });

  it('names the opened row of a table by its own name, and no longer once it is closed', async () => {
    const rows = [{ id: 'a', number: 'R-2026-0026' }, { id: 'b', number: 'R-2026-0023' }];
    frame(
      <>
        <SurfaceHeader title="Offene Posten" />
        <DataTable
          caption="Rechnungen"
          columns={[{ key: 'number', header: 'Rechnung', render: (r: (typeof rows)[number]) => r.number }]}
          rows={rows}
          rowKey={(r) => r.id}
          expand={{ render: (r) => <p>Mahnung {r.number}</p>, label: (r) => `Einzelheiten von ${r.number}`, name: (r) => r.number }}
        />
      </>,
    );
    await openAgent();
    const sees = () => [...within(panel()).getByRole('list', { name: 'Was der Agent sieht' }).querySelectorAll('.wsp-cut')].map((x) => x.textContent);
    expect(sees()).toEqual(['Offene Posten']);
    await userEvent.click(screen.getByRole('button', { name: /Einzelheiten von R-2026-0026/ }));
    await waitFor(() => expect(sees()).toEqual(['Offene Posten', 'R-2026-0026']));
    await userEvent.click(screen.getByRole('button', { name: /Einzelheiten von R-2026-0023/ }));
    await waitFor(() => expect(sees()).toEqual(['Offene Posten', 'R-2026-0023']));
    await userEvent.click(screen.getByRole('button', { name: /Einzelheiten von R-2026-0023/ }));
    await waitFor(() => expect(sees()).toEqual(['Offene Posten']));
  });

  it('on the page of a record the record stays the record, whatever row of one of its tables is open', async () => {
    const rows = [{ id: 'a', site: 'Winterthur' }];
    frame(
      <>
        <SurfaceHeader title="Kabel" back={{ path: '/items', label: 'Artikel' }} record={{ lead: null, name: 'heading', says: 'K-3150 Kabel' }} />
        <DataTable caption="Lager" columns={[{ key: 'site', header: 'Ort', render: (r: (typeof rows)[number]) => r.site }]} rows={rows} rowKey={(r) => r.id} expand={{ render: (r) => <p>Fach 3 {r.site}</p>, label: (r) => r.site }} />
      </>,
    );
    await openAgent();
    await userEvent.click(screen.getByRole('button', { name: /Winterthur/ }));
    await screen.findByText('Fach 3 Winterthur');
    expect([...within(panel()).getByRole('list', { name: 'Was der Agent sieht' }).querySelectorAll('.wsp-cut')].map((x) => x.textContent)).toEqual(['Artikel', 'K-3150 Kabel']);
  });

  it('counts the ticked rows of a table and follows them', async () => {
    const rows = [{ id: 'R-2026-0023' }, { id: 'R-2026-0024' }, { id: 'R-2026-0043' }];
    function Page() {
      const [on, setOn] = useState<string[]>(['R-2026-0023', 'R-2026-0024']);
      return (
        <>
          <SurfaceHeader title="Offene Posten" />
          <DataTable
            caption="Offene Posten"
            columns={[{ key: 'id', header: 'Rechnung', render: (r: { id: string }) => r.id }]}
            rows={rows}
            rowKey={(r) => r.id}
            selection={{ isSelected: (r) => on.includes(r.id), onToggle: (r) => setOn((was) => (was.includes(r.id) ? was.filter((x) => x !== r.id) : [...was, r.id])), label: (r) => `${r.id} markieren`, onToggleAll: () => undefined, allLabel: 'Alle markieren' }}
          />
        </>
      );
    }
    frame(<Page />);
    await openAgent();
    expect(sees()).toEqual(['Offene Posten', '2 markiert']);
    await userEvent.click(screen.getByRole('checkbox', { name: 'R-2026-0043 markieren' }));
    await waitFor(() => expect(sees()).toEqual(['Offene Posten', '3 markiert']));
    await userEvent.click(within(panel()).getByRole('button', { name: '3 markiert weglassen' }));
    expect(sees()).toEqual(['Offene Posten']);
  });
});

describe('only the guidance corpus moves into the agent (second cut)', () => {
  const entry = CONCEPTS.find((c) => c.seeAlso.length > 0)!;
  const term = entry.term['de-CH'];
  const asksTerm = `Was heisst «${term}»?`;
  function Contacts() {
    return (
      <>
        <SurfaceHeader title="Kontakte" help={<SurfaceHelp surface="Contacts" />} />
        <p data-testid="sentence">
          Hier gilt <ConceptTerm k={entry.key} text="dieses Wort" />.
        </p>
        <p>
          <span>Zahlungsfrist</span>
          <IconButton icon="info" small context="Vom Kunden. Ohne eigene Frist gilt die Standardfrist der Firma." />
        </p>
        <HelpHint label="Hilfe zu Verzugszins" title="Verzugszins" body="Von Gesetzes wegen 5 % pro Jahr, laut Vertrag auch mehr." />
      </>
    );
  }

  it('every (i) and (?) a page writes itself stays on the page and is no question of the panel', async () => {
    frame(<Contacts />);
    expect(screen.getAllByRole('button', { name: 'Info' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Hilfe zu Verzugszins' })).toBeInTheDocument();
    await openAgent();
    expect(chips()).toEqual(['Was zeigt diese Seite?', asksTerm]);
    expect(panel()).not.toHaveTextContent('Verzugszins');
    expect(panel()).not.toHaveTextContent('Zahlungsfrist');
  });

  it('the help of a page is handed over as its guidance entry, by key, and nothing else', async () => {
    const t = (key: string) => (key === 'agentPanel.q.page' ? 'Was zeigt diese Seite?' : key === 'help.docs' ? 'Dokumentation' : key);
    const handed = pageHelpHanded('Contacts', 'de-CH', t)!;
    const corpus = surfaceHelp('de-CH', 'Contacts')!;
    expect(handed.kind).toBe('page');
    expect(handed.question).toBe('Was zeigt diese Seite?');
    expect(handed.body).toBe(corpus.body);
    expect(handed.seeAlso!.map((x) => x.key)).toEqual(corpus.concepts.filter((k) => conceptByKey(k) !== undefined));
    expect(pageHelpHanded('NoSuchSurface', 'de-CH', t)).toBeNull();

    frame(<Contacts />);
    expect(screen.queryByRole('button', { name: 'Hilfe zu Kontakte' })).toBeNull();
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was zeigt diese Seite?' }));
    expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent((corpus.body as string).split('\n')[0]!);
  });

  it('a marked term stands as the words the page wrote, and its corpus entry is the question, never those words', async () => {
    const t = (key: string, params?: Record<string, string | number>) => (key === 'agentPanel.q.term' ? `Was heisst «${params!.term}»?` : key);
    const handed = termHanded(entry.key, 'de-CH', t)!;
    expect(handed.kind).toBe('term');
    expect(handed.question).toBe(asksTerm);
    expect(handed.seeAlso!.map((x) => x.key)).toEqual(entry.seeAlso.filter((k) => conceptByKey(k) !== undefined));
    expect(termHanded('no.such.term', 'de-CH', t)).toBeNull();

    frame(<Contacts />);
    expect(screen.getByTestId('sentence')).toHaveTextContent('Hier gilt dieses Wort.');
    expect(screen.queryByRole('button', { name: `Begriff ${term}` })).toBeNull();
    await openAgent();
    expect(panel()).not.toHaveTextContent('dieses Wort');
    await userEvent.click(within(panel()).getByRole('button', { name: asksTerm }));
    const talk = within(panel()).getByRole('list', { name: 'Antworten' });
    expect(talk).toHaveTextContent(entry.body['de-CH'].split('\n')[0]!.slice(0, 40));
    // A related term is the next question.
    const beside = within(within(talk).getByRole('list', { name: 'Verwandte Begriffe' })).getAllByRole('button')[0]!;
    const next = beside.textContent!;
    await userEvent.click(beside);
    expect(within(talk).getAllByRole('listitem')[0]).toHaveTextContent(`Was heisst «${next}»?`);
  });

  it('the page sentence and its help answer one question, the sentence first', async () => {
    frame(<SurfaceHeader title="Hausbuch" about="houseBook" help={<SurfaceHelp surface="Hausbuch" />} />);
    expect(screen.queryByRole('button', { name: 'Hilfe zu Hausbuch' })).toBeNull();
    await openAgent();
    expect(chips()).toEqual(['Was zeigt diese Seite?']);
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was zeigt diese Seite?' }));
    expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent(/Deine Hausregeln/);
  });

  it('a page sentence alone moves too, and is the (?) for a person who keeps the marks on the page', () => {
    const { unmount } = frame(<SurfaceHeader title="Hausbuch" about="houseBook" />);
    expect(screen.queryByRole('button', { name: 'Hilfe zu Hausbuch' })).toBeNull();
    unmount();
    frame(<SurfaceHeader title="Hausbuch" about="houseBook" />, { 'help.marks': 'page' });
    expect(screen.getByRole('button', { name: 'Hilfe zu Hausbuch' })).toBeInTheDocument();
  });

  it('a fixed sentence of the closed list is a question on the page and keeps its (i) in a dialog', async () => {
    const field = (
      <Field label="Mindestabstand" explain="dunningInterval">
        <input className="field" />
      </Field>
    );
    const { unmount } = frame(
      <>
        <SurfaceHeader title="Mahnungen" help={<SurfaceHelp surface="Dunning" />} />
        {field}
      </>,
    );
    expect(screen.queryByRole('button', { name: /Info/ })).toBeNull();
    await openAgent();
    expect(chips()).toEqual(['Was zeigt diese Seite?', 'Was bewirkt der Mindestabstand?']);
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was bewirkt der Mindestabstand?' }));
    expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent(/Standard sind 10 Tage/);
    unmount();
    frame(
      <>
        <SurfaceHeader title="Mahnungen" />
        <Modal open closeLabel="Schliessen" title="Stufe" onClose={() => undefined}>
          {field}
        </Modal>
      </>,
    );
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: /Info/ })).toBeInTheDocument();
  });

  it('what a mark says of this moment stays at the spot, the fixed sentence goes', async () => {
    frame(
      <>
        <SurfaceHeader title="Bilanz" />
        <PageExplain of="balanceOrder" keeps draw={(say) => <IconButton icon="info" name="Zur Bilanz" context={[...say.said, 'Die Bilanz geht auf.'].join(' ')} />} />
      </>,
    );
    await userEvent.hover(screen.getByRole('button', { name: 'Zur Bilanz' }));
    expect(await screen.findByText('Die Bilanz geht auf.')).toBeInTheDocument();
    await openAgent();
    expect(chips()).toEqual(['Wie ist die Bilanz gegliedert?']);
    await userEvent.click(within(panel()).getByRole('button', { name: 'Wie ist die Bilanz gegliedert?' }));
    expect(panel()).not.toHaveTextContent('Die Bilanz geht auf.');
  });

  it('keeps the corpus marks on the page for a person who set them so', () => {
    frame(<Contacts />, { 'help.marks': 'page' });
    expect(screen.getByRole('button', { name: 'Agent' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hilfe zu Kontakte' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Begriff ${term}` })).toBeInTheDocument();
  });

  it('keeps them where the panel cannot be reached: the real dialog, the real drawer, a panel of the page', () => {
    frame(
      <>
        <SurfaceHeader title="Kontakte" />
        <Modal open onClose={() => undefined} title="Kontakt bearbeiten" closeLabel="Schliessen">
          <ConceptTerm k={entry.key} />
        </Modal>
        <DetailDrawer open onClose={() => undefined} title="Muster Bau AG" closeLabel="Schliessen">
          <SurfaceHelp surface="Contacts" />
        </DetailDrawer>
        <DockedPanel title="Felder" onClose={() => undefined}>
          <SurfaceHelp surface="Items" />
        </DockedPanel>
      </>,
    );
    expect(screen.getByRole('button', { name: `Begriff ${term}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hilfe zu Kontakte' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Hilfe zu ${surfaceHelp('de-CH', 'Items')!.title}` })).toBeInTheDocument();
  });

  it('keeps them on a page that has no agent button (a head of its own), and outside the page', () => {
    frame(
      <>
        <h1>Artikel K-3150</h1>
        <SurfaceHelp surface="Contacts" />
        <ConceptTerm k={entry.key} />
      </>,
    );
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hilfe zu Kontakte' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Begriff ${term}` })).toBeInTheDocument();
    cleanup();
    const store = new PrefsStore(null, null, { useCache: false });
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws-muster">
            <PrefsProvider store={store}>
              <MemoryRouter>
                <AgentProvider>
                  <nav>
                    <SurfaceHelp surface="Contacts" />
                  </nav>
                  <main>
                    <SurfaceHeader title="Kontakte" />
                  </main>
                </AgentProvider>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'Hilfe zu Kontakte' })).toBeInTheDocument();
  });

  it('a head of its own carries the button too (a document, the old item page): the page and its record stand in the line on top, and its help moves', async () => {
    frame(
      <>
        <h1>Rechnung R-2026-0026</h1>
        <SurfaceHelp surface="Contacts" />
        <PageAgent page="Belege" record="R-2026-0026" />
      </>,
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Hilfe zu Kontakte' })).toBeNull());
    await openAgent();
    expect(within(within(panel()).getByRole('list', { name: 'Was der Agent sieht' })).getAllByRole('listitem').map((x) => x.querySelector('.wsp-cut')?.textContent)).toEqual(['Belege', 'R-2026-0026']);
  });

  it('before a company exists there is no panel: no button, and the corpus marks stay on the page', () => {
    frame(<Contacts />, {}, false);
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hilfe zu Kontakte' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Begriff ${term}` })).toBeInTheDocument();
  });

  it('has the arrow at the right of the field: off while it is empty, and it sends what Enter sends', async () => {
    agentConnected = false;
    frame(<Contacts />);
    await openAgent();
    const send = within(panel()).getByRole('button', { name: 'Fragen' });
    expect(send).toBeDisabled();
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Wer schuldet am meisten');
    expect(send).toBeEnabled();
    await userEvent.click(send);
    await waitFor(() => expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent('Wer schuldet am meisten'));
  });

  it('finds a question by its words; Enter sends the typed words, and only a question typed out is the known one', async () => {
    agentConnected = false;
    frame(<Contacts />);
    await openAgent();
    const field = within(panel()).getByRole('textbox', { name: 'Frage' });
    await userEvent.type(field, 'zeigt');
    const found = within(panel()).getByRole('list', { name: 'Fragen' });
    expect(within(found).getAllByRole('button').map((b) => b.textContent)).toEqual(['Was zeigt diese Seite?', 'Den Agenten fragen']);
    await userEvent.keyboard('{Enter}');
    const talk = within(panel()).getByRole('list', { name: 'Antworten' });
    await waitFor(() => expect(talk).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    expect(talk.querySelector('.iask-answer')).toBeNull();
    await userEvent.type(field, 'was zeigt diese seite{Enter}');
    expect(talk.querySelector('.iask-answer')).not.toBeNull();
    expect(field).toHaveValue('');
  });

  it('Escape empties the question first and closes then; in a field of the page it does nothing to the panel', async () => {
    frame(
      <>
        <Contacts />
        <input aria-label="Betrag" />
      </>,
    );
    await openAgent();
    const field = within(panel()).getByRole('textbox', { name: 'Frage' });
    await userEvent.type(field, 'zeigt');
    await userEvent.keyboard('{Escape}');
    expect(field).toHaveValue('');
    await userEvent.click(screen.getByRole('textbox', { name: 'Betrag' }));
    await userEvent.keyboard('{Escape}');
    expect(panel()).toBeInTheDocument();
    await userEvent.click(field);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
  });
});

describe('what TILL answers itself about the record', () => {
  it('offers the questions of the page source first and shows its figures; without the record they are not offered', async () => {
    const answer = vi.fn(async () => ({ ok: true as const, rows: [{ label: 'Am Lager', value: '58 kg' }, { label: 'Frei', value: '42 kg' }] }));
    function Page() {
      const source: AgentSource = { questions: [{ id: 'free', label: 'Wie viel ist frei?', heard: 'verfügbar' }], suggested: ['free'], answer };
      useAgentSource(source);
      return <SurfaceHeader title="Espresso Hausmischung" back={{ path: '/items', label: 'Artikel' }} record={{ lead: null, name: 'heading', says: 'A-1042 Espresso Hausmischung' }} />;
    }
    frame(<Page />);
    await openAgent();
    expect(sees()).toEqual(['Artikel', 'A-1042 Espresso Hausmischung']);
    expect(chips()).toEqual(['Wie viel ist frei?']);
    await userEvent.click(within(panel()).getByRole('button', { name: 'Wie viel ist frei?' }));
    await waitFor(() => expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent('Frei42 kg'));
    expect(answer).toHaveBeenCalledWith('free');
    await userEvent.click(within(panel()).getByRole('button', { name: 'A-1042 Espresso Hausmischung weglassen' }));
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'frei');
    expect(within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Den Agenten fragen']);
  });
});

describe('a sentence the page understands to the last word (agent.read_sentences)', () => {
  const answer = vi.fn(async (_id: string, input?: Readonly<Record<string, unknown>>) => ({ ok: true as const, rows: [{ label: 'Karton', value: `${String(input?.quantity)} × 12 Stück` }] }));
  function Page() {
    const source: AgentSource = {
      questions: [{ id: 'holds', label: 'Was fasst ein Karton?', heard: '' }],
      suggested: ['holds'],
      answer,
      read: (typed) => (/^wie viel sind (\d+) karton\?$/i.test(typed) ? { id: 'in_pieces', input: { quantity: Number(/\d+/.exec(typed)![0]) } } : null),
    };
    useAgentSource(source);
    return <SurfaceHeader title="Einheiten" />;
  }

  it('is answered by TILL at once with what it names, under the typed words; any other sentence goes to the agent', async () => {
    agentConnected = false;
    answer.mockClear();
    frame(<Page />);
    await openAgent();
    const field = within(panel()).getByRole('textbox', { name: 'Frage' });
    await userEvent.type(field, 'Wie viel sind 3 Karton?{Enter}');
    const talk = within(panel()).getByRole('list', { name: 'Antworten' });
    await waitFor(() => expect(talk).toHaveTextContent('3 × 12 Stück'));
    expect(talk.querySelector('.iask-me')).toHaveTextContent('Wie viel sind 3 Karton?');
    expect(answer).toHaveBeenCalledWith('in_pieces', { quantity: 3 });
    await userEvent.type(field, 'Wie viel sind 3 Karton wert?{Enter}');
    await waitFor(() => expect(talk).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('is not read where the person switched that off: the typed words go to the agent', async () => {
    agentConnected = false;
    answer.mockClear();
    frame(<Page />, { 'agent.read_sentences': false });
    await openAgent();
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Wie viel sind 3 Karton?{Enter}');
    await waitFor(() => expect(within(panel()).getByRole('list', { name: 'Antworten' })).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    expect(answer).not.toHaveBeenCalled();
  });
});

describe('the answers of a page that is no record', () => {
  it('stay when a row of its table opens or is taken away, and the question is answered by the page\'s newest word', async () => {
    const rows = [{ id: 'a', number: 'R-2026-0026' }];
    let said = 'Firma A';
    function Page() {
      const word = said;
      useAgentSource({ questions: [{ id: 'late', label: 'Was ist überfällig?', heard: '' }], suggested: ['late'], answer: async () => ({ ok: true as const, rows: [{ label: 'Überfällig', value: word }] }) });
      const [, redraw] = useState(0);
      return (
        <>
          <SurfaceHeader title="Offene Posten" />
          <button type="button" onClick={() => redraw((n) => n + 1)}>Wechseln</button>
          <DataTable caption="Rechnungen" columns={[{ key: 'number', header: 'Rechnung', render: (r: (typeof rows)[number]) => r.number }]} rows={rows} rowKey={(r) => r.id} expand={{ render: (r) => <p>Mahnung {r.number}</p>, label: (r) => r.number }} />
        </>
      );
    }
    frame(<Page />);
    await openAgent();
    said = 'Firma B';
    await userEvent.click(screen.getByRole('button', { name: 'Wechseln' }));
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was ist überfällig?' }));
    expect(await within(panel()).findByText('Firma B')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /R-2026-0026/ }));
    await screen.findByText('Mahnung R-2026-0026');
    expect(within(panel()).getByText('Firma B')).toBeTruthy();
    await userEvent.click(within(panel()).getByRole('button', { name: 'R-2026-0026 weglassen' }));
    expect(within(panel()).getByText('Firma B')).toBeTruthy();
  });
});

describe('a list and a record page that carry the same words', () => {
  it('the answers of the one never stand on the other', async () => {
    const answer = (value: string) => async () => ({ ok: true as const, rows: [{ label: 'Offen', value }] });
    const ofList: AgentSource = { questions: [{ id: 'q', label: 'Was ist offen?', heard: '' }], suggested: ['q'], answer: answer('Liste') };
    const ofRecord: AgentSource = { ...ofList, answer: answer('Kontakt') };
    function Seen({ kind, source }: { kind: 'row' | 'record'; source: AgentSource }) {
      useAgentSees(kind, 'Muster AG');
      useAgentSource(source);
      return <SurfaceHeader title="Seite" />;
    }
    function Page() {
      const [record, setRecord] = useState(false);
      return (
        <>
          <Seen key={String(record)} kind={record ? 'record' : 'row'} source={record ? ofRecord : ofList} />
          <button type="button" onClick={() => setRecord((r) => !r)}>Wechseln</button>
        </>
      );
    }
    frame(<Page />);
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was ist offen?' }));
    expect(await within(panel()).findByText('Liste')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Wechseln' }));
    await waitFor(() => expect(within(panel()).queryByText('Liste')).toBeNull());
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was ist offen?' }));
    expect(await within(panel()).findByText('Kontakt')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Wechseln' }));
    await waitFor(() => expect(within(panel()).queryByText('Kontakt')).toBeNull());
  });
});

describe('what a page asks and draws itself', () => {
  it('a door of the page opens the panel with its question, under the door words, and the answer may carry a card', async () => {
    const answer = vi.fn(async (_id: string, input?: Readonly<Record<string, unknown>>) => ({ ok: true as const, rows: [], node: <button type="button">Karton {String(input?.size)} Stück übernehmen</button> }));
    function Page() {
      useAgentSource({ questions: [{ id: 'size_order', label: 'Neue Grösse', heard: '' }], suggested: [], answer });
      const ask = useAgentAsk();
      return (
        <>
          <SurfaceHeader title="Einheiten" />
          <button type="button" onClick={() => ask?.('size_order', { size: 8 }, 'Karton 8 Stück ab 1.2.')}>Aufträge 1</button>
        </>
      );
    }
    frame(<Page />);
    expect(screen.queryByRole('complementary', { name: 'Agent' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Aufträge 1' }));
    const talk = await within(panel()).findByRole('list', { name: 'Antworten' });
    await waitFor(() => expect(within(talk).getByRole('button', { name: 'Karton 8 Stück übernehmen' })).toBeInTheDocument());
    expect(talk.querySelector('.iask-me')).toHaveTextContent('Karton 8 Stück ab 1.2.');
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith('size_order', { size: 8 });
    // Closed and opened again, the door's question is not asked a second time.
    await userEvent.click(within(panel()).getByRole('button', { name: /Schliessen/ }));
    await openAgent();
    expect(answer).toHaveBeenCalledTimes(1);
  });
});

describe('two records of the same name', () => {
  function Two({ ready }: { ready: (id: string) => boolean }) {
    const [id, setId] = useState('a');
    const [, again] = useState(0);
    useAgentSource(ready(id) ? { questions: [{ id: 'open', label: 'Was ist offen?', heard: '' }], suggested: ['open'], answer: async () => ({ ok: true, rows: [{ label: `Posten ${id}` }] }) } : null);
    const ask = useAgentAsk();
    return (
      <>
        <SurfaceHeader title="Karton" back={{ path: '/items', label: 'Artikel' }} record={{ name: 'heading', lead: null, id }} />
        <button type="button" onClick={() => setId(id === 'a' ? 'b' : 'a')}>Nächster</button>
        <button type="button" onClick={() => again((n) => n + 1)}>Geladen</button>
        <button type="button" onClick={() => ask?.('open', undefined, 'Von der Tür')}>Tür</button>
      </>
    );
  }

  it('do not keep each other’s answers', async () => {
    frame(<Two ready={() => true} />);
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Was ist offen?' }));
    expect(await within(panel()).findByText('Posten a')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Nächster' }));
    await waitFor(() => expect(within(panel()).queryByText('Posten a')).toBeNull());
  });

  it('an answer about the opened row goes when another row opens, and its question is offered again', async () => {
    function List() {
      const [row, setRow] = useState<string | null>('r1');
      useAgentSees('row', row === null ? null : 'R-1', row ?? undefined);
      useAgentSource({ questions: [{ id: 'credits', label: 'Welche Guthaben gibt es?', heard: '', ofRow: true }], suggested: ['credits'], answer: async () => ({ ok: true, rows: [{ label: `Guthaben ${row}` }] }) });
      return (
        <>
          <SurfaceHeader title="Offene Posten" />
          <button type="button" onClick={() => setRow('r2')}>Zweite</button>
          <button type="button" onClick={() => setRow(null)}>Zu</button>
        </>
      );
    }
    frame(<List />);
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Welche Guthaben gibt es?' }));
    expect(await within(panel()).findByText('Guthaben r1')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Zu' }));
    expect(within(panel()).getByText('Guthaben r1')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Zweite' }));
    await waitFor(() => expect(within(panel()).queryByText('Guthaben r1')).toBeNull());
    await userEvent.click(within(panel()).getByRole('button', { name: 'Welche Guthaben gibt es?' }));
    expect(await within(panel()).findByText('Guthaben r2')).toBeTruthy();
  });

  it('asked again after a failure, a question about a row is still about that row, also when the row was closed', async () => {
    let works = false;
    function List() {
      const [row, setRow] = useState<string | null>('r1');
      useAgentSees('row', row === null ? null : 'R-1', row ?? undefined);
      useAgentSource({
        questions: row === null ? [{ id: 'all', label: 'Was ist überfällig?', heard: '' }] : [{ id: 'credits', label: 'Welche Guthaben gibt es?', heard: '', ofRow: true }],
        suggested: ['credits'],
        answer: async () => {
          if (!works) throw new Error('unterbrochen');
          return { ok: true, rows: [{ label: `Guthaben von ${row ?? 'niemandem'}` }] };
        },
      });
      return (
        <>
          <SurfaceHeader title="Offene Posten" />
          <button type="button" onClick={() => setRow(null)}>Zu</button>
        </>
      );
    }
    frame(<List />);
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Welche Guthaben gibt es?' }));
    const again = await within(panel()).findByRole('button', { name: 'Erneut versuchen' });
    await userEvent.click(screen.getByRole('button', { name: 'Zu' }));
    works = true;
    await userEvent.click(again);
    expect(await within(panel()).findByText('Guthaben von r1')).toBeTruthy();
  });

  it('an explanation that names the customer is said as the page says it now, and goes with it; a fixed one stays', async () => {
    function Draft() {
      const [name, setName] = useState<string | null>('Muster AG');
      return (
        <>
          <SurfaceHeader title="Rechnung" />
          <PageExplain of="writingModel" />
          {name === null ? null : <PageExplain of="termsContact" values={{ name, days: 45 }} />}
          <button type="button" onClick={() => setName('Beispiel GmbH')}>Anderer Kunde</button>
          <button type="button" onClick={() => setName(null)}>Ohne Kunde</button>
        </>
      );
    }
    frame(<Draft />);
    await openAgent();
    await userEvent.click(within(panel()).getByRole('button', { name: 'Woher kommt die Zahlungsfrist?' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Muster AG'));
    await userEvent.click(within(panel()).getAllByRole('button').find((b) => b.closest('.agent-dock__chips') !== null)!);
    await userEvent.click(screen.getByRole('button', { name: 'Anderer Kunde' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Beispiel GmbH'));
    expect(panel()).not.toHaveTextContent('Muster AG');
    await userEvent.click(screen.getByRole('button', { name: 'Ohne Kunde' }));
    await waitFor(() => expect(panel()).not.toHaveTextContent('Beispiel GmbH'));
    expect(within(panel()).getAllByRole('listitem').some((x) => x.querySelector('.iask-me') !== null)).toBe(true);
  });

  it('a copied question keeps the record it was asked on, and a cross takes only that one away', async () => {
    agentConnected = true;
    const write = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    try {
      function Drafts() {
        const [id, setId] = useState('a');
        return (
          <>
            <SurfaceHeader title="Rechnung Entwurf" back={{ path: '/documents', label: 'Belege' }} record={{ name: 'heading', lead: null, id, says: `Entwurf ${id === 'a' ? 'eins' : 'zwei'}` }} />
            <button type="button" onClick={() => setId((was) => (was === 'a' ? 'b' : 'c'))}>Nächster</button>
          </>
        );
      }
      frame(<Drafts />);
      await openAgent();
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt{Enter}');
      const again = await within(panel()).findByRole('button', { name: 'Frage kopieren' });
      await userEvent.click(screen.getByRole('button', { name: 'Nächster' }));
      await userEvent.click(again);
      expect(write.mock.calls.at(-1)![0]).toContain('Entwurf eins');
      const sees = () => within(panel()).getByRole('list', { name: 'Was der Agent sieht' });
      await userEvent.click(within(sees()).getAllByRole('button')[0]!);
      expect(sees()).not.toHaveTextContent('Entwurf zwei');
      await userEvent.click(screen.getByRole('button', { name: 'Nächster' }));
      await waitFor(() => expect(sees()).toHaveTextContent('Entwurf zwei'));
    } finally {
      agentConnected = false;
      document.querySelectorAll('iframe').forEach((f) => f.remove());
    }
  });

  it('a question of a door that waited for its figures is not answered on the next record', async () => {
    let bReady = false;
    frame(<Two ready={(id) => id === 'b' && bReady} />);
    await userEvent.click(screen.getByRole('button', { name: 'Tür' }));
    await screen.findByRole('complementary', { name: 'Agent' });
    await userEvent.click(screen.getByRole('button', { name: 'Nächster' }));
    bReady = true;
    await userEvent.click(screen.getByRole('button', { name: 'Geladen' }));
    expect(await within(panel()).findByRole('button', { name: 'Was ist offen?' })).toBeTruthy();
    expect(within(panel()).queryByText('Von der Tür')).toBeNull();
    expect(within(panel()).queryByText('Posten b')).toBeNull();
    // On its own record a door is still answered.
    await userEvent.click(screen.getByRole('button', { name: 'Tür' }));
    expect(await within(panel()).findByText('Posten b')).toBeTruthy();
  });
});

describe('a question in the person own words', () => {
  it('waits while no agent is connected, and can be discarded', async () => {
    agentConnected = false;
    frame(<Invoice />);
    await openAgent();
    expect(panel()).toHaveTextContent('Kein Agent verbunden. TILL antwortet selbst.');
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Soll ich Gasthof Adler anrufen{Enter}');
    const talk = within(panel()).getByRole('list', { name: 'Antworten' });
    await waitFor(() => expect(talk).toHaveTextContent('Wartet, bis ein Agent verbunden ist.'));
    expect(within(talk).getByRole('link', { name: 'Agent verbinden' })).toHaveAttribute('href', '/agent');
    // As picked: a waiting question offers to connect an agent or to discard it, nothing else.
    expect(within(talk).queryByRole('button', { name: 'Frage kopieren' })).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    await userEvent.click(within(talk).getByRole('button', { name: 'Verwerfen' }));
    expect(talk).not.toHaveTextContent('Gasthof Adler');
  });

  it('hands the question and the names of the line on top to the person agent app, nothing else, and never leaves the page', async () => {
    agentConnected = true;
    const leave = vi.fn();
    window.addEventListener('beforeunload', leave);
    frame(<Invoice />);
    await openAgent();
    await waitFor(() => expect(panel()).not.toHaveTextContent('Kein Agent verbunden'));
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Soll ich Gasthof Adler anrufen{Enter}');
    await waitFor(() => expect(panel()).toHaveTextContent('In deiner Agenten-App geöffnet. Drück dort Enter.'));
    const frames = document.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.hidden).toBe(true);
    expect(leave).not.toHaveBeenCalled();
    window.removeEventListener('beforeunload', leave);
    const address = frames[0]!.getAttribute('src')!;
    expect(address.startsWith('claude://claude.ai/new?q=')).toBe(true);
    expect(decodeURIComponent(address.split('?q=')[1]!)).toBe('Soll ich Gasthof Adler anrufen\n\nIch bin in TILL auf der Seite «Belege».\nOffen ist: Rechnung R-2026-0026.');
    frames[0]!.remove();
    agentConnected = false;
  });

  it('copies in an older TILL app that has no door to an agent app', async () => {
    agentConnected = true;
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    (window as unknown as { webkit?: unknown }).webkit = { messageHandlers: { till: { postMessage: () => undefined } } };
    try {
      frame(<SurfaceHeader title="Bank" />);
      await openAgent();
      await waitFor(() => expect(panel()).not.toHaveTextContent('Kein Agent verbunden'));
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt noch{Enter}');
      await waitFor(() => expect(panel()).toHaveTextContent('Frage kopiert. Füg sie in deinem Agenten ein.'));
      expect(document.querySelector('iframe')).toBeNull();
      expect(write).toHaveBeenCalledWith('Was fehlt noch\n\nIch bin in TILL auf der Seite «Bank».');
    } finally {
      delete (window as unknown as { webkit?: unknown }).webkit;
      agentConnected = false;
    }
  });

  it('in the TILL app the shell opens the connected agent and says so; where no app is installed the question is copied', async () => {
    agentConnected = true;
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    let installed = true;
    const tillAgent = vi.fn(async (_address: unknown) => installed);
    (window as unknown as { webkit?: unknown }).webkit = { messageHandlers: { till: { postMessage: () => undefined }, tillAgent: { postMessage: tillAgent } } };
    try {
      frame(<SurfaceHeader title="Bank" />);
      await openAgent();
      await waitFor(() => expect(panel()).not.toHaveTextContent('Kein Agent verbunden'));
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt noch{Enter}');
      await waitFor(() => expect(panel()).toHaveTextContent('In deiner Agenten-App geöffnet. Drück dort Enter.'));
      expect(String(tillAgent.mock.calls[0]![0]).startsWith('claude://claude.ai/new?q=Was%20fehlt%20noch')).toBe(true);
      expect(document.querySelector('iframe')).toBeNull();
      expect(write).not.toHaveBeenCalled();
      installed = false;
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Und morgen{Enter}');
      await waitFor(() => expect(panel()).toHaveTextContent('Frage kopiert. Füg sie in deinem Agenten ein.'));
    } finally {
      delete (window as unknown as { webkit?: unknown }).webkit;
      agentConnected = false;
    }
  });

  it('another agent is opened by its own link, and one without a link gets the question on the clipboard', async () => {
    expect([appOfAgent('claude-ai'), appOfAgent('claude-code'), appOfAgent('codex-mcp-client'), appOfAgent('cursor-vscode'), appOfAgent('Claude'), appOfAgent('Muster'), appOfAgent(null)]).toEqual(['claude_desktop', 'claude_code', 'codex', 'cursor', null, null, null]);
    expect(agentAppAddress('auto', 'a b', 'codex-mcp-client')).toBe('codex://threads/new?prompt=a%20b');
    expect(agentAppAddress('auto', 'a b', 'cursor-vscode')).toBe('cursor://anysphere.cursor-deeplink/prompt?text=a%20b');
    expect(agentAppAddress('auto', 'a b', 'Muster')).toBeNull();
    agentConnected = true;
    agentName = 'Muster';
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    try {
      frame(<SurfaceHeader title="Bank" />);
      await openAgent();
      await waitFor(() => expect(panel()).not.toHaveTextContent('Kein Agent verbunden'));
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt noch{Enter}');
      await waitFor(() => expect(panel()).toHaveTextContent('Frage kopiert. Füg sie in deinem Agenten ein.'));
      expect(document.querySelector('iframe')).toBeNull();
    } finally {
      agentConnected = false;
      agentName = 'claude-ai';
    }
  });

  it('in the TILL app the clipboard write starts with the key press and is filled only when no app opened', async () => {
    const got: Promise<Blob>[] = [];
    vi.stubGlobal('ClipboardItem', class { constructor(parts: Record<string, Promise<Blob>>) { got.push(parts['text/plain']!); } });
    let started = false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: () => ((started = true), got.at(-1)!.then(() => undefined)) } });
    let answer: (yes: boolean) => void = () => undefined;
    (window as unknown as { webkit?: unknown }).webkit = { messageHandlers: { till: {}, tillAgent: { postMessage: () => new Promise<boolean>((r) => { answer = r; }) } } };
    try {
      for (const [yes, says] of [[false, 'copied'], [true, 'opened']] as const) {
        started = false;
        const done = openOrCopy('claude://claude.ai/new?q=a', 'a');
        expect(started).toBe(true);
        answer(yes);
        expect(await done).toBe(says);
      }
      expect((await got[0]!).size).toBe(1);
      await expect(got[1]!).rejects.toThrow();
    } finally {
      delete (window as unknown as { webkit?: unknown }).webkit;
      vi.unstubAllGlobals();
    }
  });

  it('knows the agent of a process of its own from the books, and none where none ever worked', () => {
    expect(connectedAgent({ agent: null, lastAgent: { client: 'claude-ai', lastSeenAt: 'x' } })).toEqual({ client: 'claude-ai' });
    expect(connectedAgent({ agent: { client: 'claude-code' }, lastAgent: { client: 'claude-ai' } })).toEqual({ client: 'claude-code' });
    // The newer of the two, whichever door it came through.
    expect(connectedAgent({ agent: { client: 'codex', lastSeenAt: '2026-06-01T08:00:00.000Z' }, lastAgent: { client: 'claude-ai', lastSeenAt: '2026-06-02T08:00:00.000Z' } })).toEqual({ client: 'claude-ai' });
    expect(connectedAgent({ agent: { client: 'codex', lastSeenAt: '2026-06-03T08:00:00.000Z' }, lastAgent: { client: 'claude-ai', lastSeenAt: '2026-06-02T08:00:00.000Z' } })).toEqual({ client: 'codex' });
    expect(connectedAgent({ agent: { client: null }, lastAgent: null })).toEqual({ client: null });
    expect(connectedAgent({ agent: null, lastAgent: null })).toBeNull();
    expect(connectedAgent({ ok: true })).toBeNull();
    expect(connectedAgent(null)).toBeNull();
  });

  it('a browser that only has the bare bridge object (Safari) is no TILL window: the address is tried', async () => {
    agentConnected = true;
    (window as unknown as { webkit?: unknown }).webkit = { messageHandlers: {} };
    try {
      frame(<SurfaceHeader title="Bank" />);
      await openAgent();
      await waitFor(() => expect(panel()).not.toHaveTextContent('Kein Agent verbunden'));
      await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt noch{Enter}');
      await waitFor(() => expect(document.querySelectorAll('iframe')).toHaveLength(1));
      document.querySelector('iframe')!.remove();
    } finally {
      delete (window as unknown as { webkit?: unknown }).webkit;
      agentConnected = false;
    }
  });

  it('a page with many explanations offers every one of them in turn', async () => {
    frame(<><SurfaceHeader title="Bank" />{(['writingModel', 'offlineProof', 'agentSeat', 'feedPath', 'tradeIn', 'overReceipt', 'assetInputTax', 'goodsWithoutCost', 'costRateMissing'] as const).map((of) => <PageExplain key={of} of={of} name={of} />)}</>);
    await openAgent();
    const chips = () => within(within(panel()).getByRole('list', { name: 'Fragen' })).getAllByRole('button').map((x) => x.textContent!);
    const seen = new Set<string>(chips());
    for (let i = 0; i < 9; i += 1) {
      await userEvent.click(within(panel()).getAllByRole('button', { name: chips()[0]! })[0]!);
      for (const c of chips()) seen.add(c);
    }
    expect(seen.size).toBeGreaterThanOrEqual(9);
  });

  it('only copies where the person set the clipboard', async () => {
    agentConnected = false;
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    frame(<SurfaceHeader title="Bank" />, { 'agent.panel_app': 'copy' });
    await openAgent();
    await userEvent.type(within(panel()).getByRole('textbox', { name: 'Frage' }), 'Was fehlt noch{Enter}');
    await waitFor(() => expect(panel()).toHaveTextContent('Frage kopiert. Füg sie in deinem Agenten ein.'));
    expect(write).toHaveBeenCalledWith('Was fehlt noch\n\nIch bin in TILL auf der Seite «Bank».');
  });

  it('builds the address of each app, and none for the clipboard', () => {
    expect(agentAppAddress('claude_desktop', 'a b')).toBe('claude://claude.ai/new?q=a%20b');
    expect(agentAppAddress('claude_code', 'a b')).toBe('claude-cli://open?q=a%20b');
    expect(agentAppAddress('copy', 'a b')).toBeNull();
    // The address keeps under its length, umlauts counted as they stand in it.
    expect(agentAppAddress('claude_code', 'ä'.repeat(4000))!.length).toBeLessThanOrEqual('claude-cli://open?q='.length + 4500);
  });
});
