/**
 * The guided first start (the owner's pick B of 23.12.2026): company, data, bank, done, one column, every step to be left
 * for later; the agent on top, what it makes said with its way back; and the way in when somebody comes back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { watchReads } from '../../test-transport';
import { FirstRun } from './FirstRun';
import { dataWhole, ibanHolds } from './guided';
import listAccounts from '../Accounts/list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse | Promise<RestResponse>)>;

const ADAPTERS = [
  { id: 'csv', label: 'CSV', dataClasses: ['chart_of_accounts', 'contacts'] },
  { id: 'banana_tsv', label: 'Banana (TSV)', dataClasses: ['chart_of_accounts', 'opening_balances'] },
  { id: 'bexio_csv', label: 'bexio (CSV)', dataClasses: ['contacts'] },
];
const WS = { workspaceId: 'ws_1', name: 'Atelier Feldmann GmbH' };
const IBAN = 'CH93 0076 2011 6238 5295 7';

function Elsewhere() {
  const at = useLocation();
  return <p>{`Seite ${at.pathname} ${JSON.stringify(at.state)}`}</p>;
}

/** An engine that keeps what the steps write. `settings` and `step` are what the book holds when the page opens. */
function show(opts: { canned?: Canned; can?: (capability: string) => boolean; companies?: { workspaceId: string; name: string }[]; settings?: Record<string, unknown>; step?: string | null } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  let companies = opts.companies ?? [];
  let step = opts.step ?? null;
  const book: Canned = {
    list_workspaces: () => ok({ workspaces: companies }),
    delivery_status: ok({ mode: 'up', scheduler: { enabled: true, lastTickAt: null, nextTickAt: null }, agent: null, mayCreateCompany: true }),
    list_restorable_backups: ok({ backups: [], currentSchemaVersion: 1 }),
    migration_list_source_adapters: ok({ adapters: ADAPTERS }),
    create_workspace: (input) => {
      const made = { workspaceId: `ws_${companies.length + 1}`, name: String(input.name) };
      companies = [...companies, made];
      return ok({ workspaceId: made.workspaceId });
    },
    config_standards: ok({ standards: [] }),
    settings_get: (input) => ok({ setting: { value: opts.settings?.[String(input.key)] } }),
    settings_set: ok({}),
    get_onboarding_progress: () => ok({ progress: step === null ? null : { path: 'fresh', step, completedAt: null, updatedAt: '2026-12-22T16:42:00.000Z' } }),
    advance_onboarding_step: (input) => {
      step = String(input.step);
      return ok({});
    },
    setup_status: ok({ steps: [{ id: 'Z1', values: { ledgerAccountId: 'acc_1020' } }] }),
    create_bank_account: ok({ bankAccountId: 'ba_1' }),
    archive_bank_account: ok({}),
    list_accounts: ok({ accounts: [{ ...listAccounts.accounts.find((a) => a.number === '1020'), id: 'acc_1020' }] }),
    ...opts.canned,
  };
  const inner: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const entry = book[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  const view = render(
    <MemoryRouter initialEntries={['/first-run']}>
      <I18nProvider initialLocale="de-CH">
        <TillClientProvider client={new TillClient(watchReads(inner))}>
          <WorkspaceProvider initialId={companies.at(-1)?.workspaceId ?? null}>
            <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: opts.can ?? (() => true) }}>
              <Routes>
                <Route path="/first-run" element={<FirstRun />} />
                <Route path="*" element={<Elsewhere />} />
              </Routes>
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
  return { ...view, calls, of: (action: string) => calls.filter((c) => c.action === action), user: userEvent.setup() };
}

const steps = (): HTMLElement => screen.getByRole('navigation', { name: 'Schritte' });
const at = (): string => steps().querySelector('[aria-current]')?.textContent ?? '';
const press = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
async function toData(s: ReturnType<typeof show>): Promise<void> {
  await screen.findByRole('navigation', { name: 'Schritte' });
  await s.user.type(screen.getByLabelText('Firmenname'), WS.name);
  await s.user.click(press('Anlegen'));
  await screen.findByRole('heading', { name: 'Was bringst du mit?' });
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

describe('the guided first start', () => {
  it('goes company, data, bank, done; each step says what is done, and nothing is asked twice', async () => {
    const s = show();
    await toData(s);
    expect(at()).toBe('Daten');
    expect(s.of('advance_onboarding_step').at(-1)?.input.step).toBe('start_data');
    expect(press('Weiter')).toBeDisabled();
    await s.user.click(press('Nichts, ich fange neu an'));
    await s.user.click(press('Weiter'));
    await screen.findByRole('heading', { name: 'Dein Bankkonto' });
    expect(s.of('settings_set')[0]?.input).toMatchObject({ workspaceId: 'ws_1', key: 'setup.source', value: 'new' });
    await s.user.type(screen.getByLabelText('IBAN'), IBAN);
    await s.user.click(press('Hinzufügen'));
    await waitFor(() => expect(s.of('create_bank_account')).toHaveLength(1));
    expect(s.of('create_bank_account')[0]?.input).toMatchObject({ workspaceId: 'ws_1', iban: IBAN.replace(/ /g, ''), currency: 'CHF' });
    await s.user.click(press('Weiter'));
    const list = await screen.findByText('Atelier Feldmann GmbH · Dienstleistung');
    expect(list.closest('ul')).toHaveTextContent(IBAN);
    expect(list.closest('ul')).toHaveTextContent('nichts mitgebracht');
    expect((await axe(s.container)).violations).toEqual([]);
    await s.user.click(press('Zur Übersicht'));
    await screen.findByText(/^Seite \//);
    expect(s.of('advance_onboarding_step').at(-1)?.input).toMatchObject({ step: 'start_done', completed: true });
    expect(window.localStorage.getItem('till.firstStart.open')).toBeNull();
  });

  it('every step waits when it has to: «Später» leaves it open and says so at the end', async () => {
    const s = show();
    await toData(s);
    await s.user.click(press('Später'));
    await screen.findByRole('heading', { name: 'Dein Bankkonto' });
    await s.user.click(press('Später'));
    await waitFor(() => expect(at()).toBe('Fertig'));
    expect(screen.getAllByText('später')).toHaveLength(2);
    expect(s.of('create_bank_account')).toHaveLength(0);
    await s.user.click(within(steps()).getByRole('button', { name: 'Daten' }));
    await screen.findByRole('heading', { name: 'Was bringst du mit?' });
  });

  it('a statement names its own account or none: never the IBAN of a payer, never a guessed currency', async () => {
    const camt = (acct: string, ccy = 'CHF') => new File([`<Document><Stmt><Acct>${acct}</Acct><Ntry><Amt Ccy="${ccy}">5.00</Amt><DbtrAcct><Id><IBAN>${IBAN.replace(/ /g, '')}</IBAN></Id></DbtrAcct></Ntry></Stmt></Document>`], 'auszug.xml', { type: 'text/xml' });
    const s = show({ companies: [WS], step: 'start_bank' });
    await screen.findByLabelText('IBAN');
    const input = s.container.querySelector('input[type=file]') as HTMLInputElement;
    await s.user.upload(input, camt('<Id><Othr><Id>123-4</Id></Othr></Id>'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await s.user.upload(input, camt('<Id><IBAN>CH5604835012345678009</IBAN></Id>', 'EUR'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('EUR'));
    expect(s.of('create_bank_account')).toHaveLength(0);
  });

  it('the cross takes a file off the list and leaves it in the book', async () => {
    const s = show({
      companies: [WS],
      step: 'start_data',
      canned: { files_upload: ok({ file: { id: 'f_1' } }), migration_discover_source: ok({ files: [{ filename: 'a.csv', dataClasses: [], rowCount: 2 }] }) },
    });
    await screen.findByRole('heading', { name: 'Was bringst du mit?' });
    await s.user.click(press('Dateien, egal welche'));
    await s.user.upload(s.container.querySelector('input[type=file]') as HTMLInputElement, new File(['x;y'], 'a.csv', { type: 'text/csv' }));
    await screen.findByText('a.csv', { selector: '.firstrun-file-name' });
    const before = s.calls.length;
    await s.user.click(screen.getByRole('button', { name: /^Von der Liste nehmen/ }));
    await waitFor(() => expect(screen.queryByText('a.csv', { selector: '.firstrun-file-name' })).toBeNull());
    expect(s.calls.slice(before)).toEqual([]);
  });

  it('refuses a wrong IBAN before anything is called, and says it at the field', async () => {
    const s = show({ companies: [WS], step: 'start_bank' });
    const field = await screen.findByLabelText('IBAN');
    await s.user.type(field, 'CH93 0076 2011 6238 5295 8');
    await s.user.click(press('Hinzufügen'));
    expect(screen.getByRole('alert')).toHaveTextContent('Diese IBAN stimmt nicht.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(s.of('create_bank_account')).toHaveLength(0);
  });

  it('a statement in another currency opens no account: this step makes one in francs', async () => {
    const s = show({ companies: [WS], step: 'start_bank' });
    await screen.findByLabelText('IBAN');
    const camt = `<Document><BkToCstmrStmt><Stmt><Acct><Id><IBAN>${IBAN.replace(/ /g, '')}</IBAN></Id><Ccy>EUR</Ccy></Acct></Stmt></BkToCstmrStmt></Document>`;
    await s.user.upload(s.container.querySelector('input[type=file]') as HTMLInputElement, new File([camt], 'auszug.xml', { type: 'text/xml' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('EUR');
    expect(s.of('create_bank_account')).toHaveLength(0);
  });

  it('names the exports a program brings; the programs the company switched off are not offered', async () => {
    const s = show({ companies: [WS], step: 'start_data', settings: { 'setup.sources': 'banana_tsv' } });
    await s.user.click(await screen.findByRole('button', { name: 'Aus einem anderen ERP' }));
    const programs = screen.getByRole('group', { name: 'Aus einem anderen ERP' });
    await waitFor(() => expect(within(programs).getAllByRole('button').map((b) => b.textContent)).toEqual(['Banana', 'Etwas anderes']));
    await s.user.click(within(programs).getByRole('button', { name: 'Banana' }));
    expect(screen.getAllByText('fehlt noch')).toHaveLength(2);
    expect(press('Weiter')).toBeDisabled();
  });

  it('comes back to the step it was left at, and says when that was', async () => {
    show({ companies: [WS], step: 'start_bank' });
    await screen.findByRole('heading', { name: 'Dein Bankkonto' });
    expect(screen.getByText(/^Zuletzt 22\.12/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: WS.name })).toBeInTheDocument();
  });

  it('the settings carry it: no agent row, and straight on after «Anlegen»', async () => {
    const s = show({ companies: [WS], settings: { 'setup.first_run_shape': 'steps', 'setup.agent_row': 'hidden', 'setup.steps_after_create': 'skip' } });
    await screen.findByRole('heading', { level: 1, name: 'Weitere Firma' });
    expect(screen.queryByText('Dein Agent')).toBeNull();
    await s.user.type(screen.getByLabelText('Firmenname'), 'Zweite GmbH');
    await s.user.click(press('Anlegen'));
    await screen.findByText(/^Seite \//);
  });

  it('a company that was there before the guided start keeps its one screen', async () => {
    show({ companies: [WS] });
    await waitFor(() => expect(screen.getByRole('link', { name: /Übersicht/ })).toHaveClass('btn--primary'));
    expect(screen.queryByRole('navigation', { name: 'Schritte' })).toBeNull();
  });

  it('who may not create a company reads so, with nothing to fill in', async () => {
    show({ canned: { delivery_status: ok({ mode: 'serve', scheduler: { enabled: true, lastTickAt: null, nextTickAt: null }, agent: null, mayCreateCompany: false }) } });
    await screen.findByText('Du kannst hier keine Firma anlegen');
    expect(screen.queryByLabelText('Firmenname')).toBeNull();
  });
});

describe('the agent on the first start', () => {
  const seen = (made: Record<string, unknown>[] = []) => ({ client: 'Claude', lastSeenAt: new Date().toISOString(), made });
  const status = (agent: unknown): RestResponse => ok({ mode: 'up', scheduler: { enabled: true, lastTickAt: null, nextTickAt: null }, agent, mayCreateCompany: true });

  it('«Verbinden» gives the sentence to say; the cross folds the row to an icon, for good in this browser', async () => {
    const s = show();
    await s.user.click(await screen.findByRole('button', { name: 'Verbinden' }));
    expect(screen.getByText('wartet auf deinen Agenten')).toBeInTheDocument();
    expect(screen.getByText(/Verbinde dich über MCP mit TILL unter .*\/mcp\. Leg dann meine Firma an\./)).toBeInTheDocument();
    await s.user.click(press('Ohne Agent'));
    expect(screen.queryByText('wartet auf deinen Agenten')).toBeNull();
    s.unmount();
    const again = show();
    await again.user.click(await screen.findByRole('button', { name: 'Dein Agent' }));
    expect(screen.getByText('nicht verbunden')).toBeInTheDocument();
  });

  it('a company the agent makes is said, and has no «Rückgängig» here', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let agent: unknown = null;
    let companies: { workspaceId: string; name: string }[] = [];
    const s = show({ canned: { delivery_status: () => status(agent), list_workspaces: () => ok({ workspaces: companies }) } });
    await screen.findByText('nicht verbunden');
    companies = [WS];
    agent = seen([{ verb: 'create_workspace', workspaceId: 'ws_1', ref: 'ws_1', at: '2026-12-23T10:00:00.000Z' }]);
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(await screen.findByText('Vom Agenten angelegt: Atelier Feldmann GmbH')).toBeInTheDocument();
    expect(screen.getByText('Claude verbunden')).toBeInTheDocument();
    expect(at()).toBe('Daten');
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    expect(s.of('archive_workspace')).toHaveLength(0);
  });

  it('its bank account fills the step, also when it was made while the page was away, and goes back once', async () => {
    const made = [{ verb: 'create_bank_account', workspaceId: 'ws_1', ref: 'ba_7', at: '2026-12-23T10:00:00.000Z' }];
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: { delivery_status: status(seen(made)), get_bank_account: ok({ bankAccount: { id: 'ba_7', iban: IBAN.replace(/ /g, '') } }) },
    });
    expect(await screen.findByText(`Vom Agenten angelegt: Bankkonto ${IBAN}`)).toBeInTheDocument();
    await waitFor(() => expect(at()).toBe('Fertig'));
    await s.user.click(press('Rückgängig'));
    await screen.findByLabelText('IBAN');
    expect(s.of('archive_bank_account')[0]?.input).toMatchObject({ workspaceId: 'ws_1', bankAccountId: 'ba_7', onlyIfEmpty: true });
    s.unmount();
    show({ companies: [WS], step: 'start_bank', canned: { delivery_status: status(seen(made)) } });
    await screen.findByText('Claude verbunden');
    expect(screen.getByLabelText('IBAN')).toBeInTheDocument();
    expect(screen.queryByText(/Vom Agenten angelegt/)).toBeNull();
  });

  it('a bank account the agent may only propose waits for the person here, and a yes fills the step', async () => {
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: {
        delivery_status: status(seen()),
        list_drafted_actions: ok({ actions: [{ actionId: 'aa_1', actionTool: 'create_bank_account', payload: { iban: IBAN.replace(/ /g, ''), name: 'Geschäftskonto', ledgerAccountId: 'acc_1020', idempotencyKey: 'k' } }] }),
        approve_drafted_action: ok({ actionId: 'aa_1', status: 'executed', result: { ok: true, bankAccountId: 'ba_8' } }),
      },
    });
    const line = (await screen.findByText('Geschäftskonto · CHF · 1020 Bankkonto')).closest('.firstrun-log') as HTMLElement;
    expect(line).toHaveTextContent(`Vorschlag vom Agenten: Bankkonto ${IBAN}`);
    expect(s.of('approve_drafted_action')).toHaveLength(0);
    await s.user.click(within(line).getByRole('button', { name: 'Anlegen' }));
    await waitFor(() => expect(at()).toBe('Fertig'));
    expect(s.of('approve_drafted_action')[0]?.input).toEqual({ workspaceId: 'ws_1', actionId: 'aa_1' });
    expect(screen.getByText(`Vom Agenten angelegt: Bankkonto ${IBAN}`)).toBeInTheDocument();
  });

  it('the proposal can be refused in its place, and while it waits the agent row asks nothing twice', async () => {
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: {
        delivery_status: status(seen()),
        list_drafted_actions: ok({ actions: [{ actionId: 'aa_1', actionTool: 'create_bank_account', payload: { iban: IBAN.replace(/ /g, ''), name: 'Geschäftskonto', ledgerAccountId: 'acc_1020' } }] }),
        reject_drafted_action: ok({ actionId: 'aa_1', status: 'rejected' }),
      },
    });
    const line = (await screen.findByText('Geschäftskonto · CHF · 1020 Bankkonto')).closest('.firstrun-log') as HTMLElement;
    expect(screen.queryByText(/Welche IBAN hat dein Geschäftskonto/)).toBeNull();
    await s.user.click(within(line).getByRole('button', { name: /^Ablehnen/ }));
    await waitFor(() => expect(screen.queryByText(/Vorschlag vom Agenten/)).toBeNull());
    expect(s.of('reject_drafted_action')[0]?.input).toEqual({ workspaceId: 'ws_1', actionId: 'aa_1', reason: 'Beim Einrichten abgelehnt' });
    expect(s.of('approve_drafted_action')).toHaveLength(0);
    expect(at()).toBe('Bank');
    expect(screen.getByText(/Welche IBAN hat dein Geschäftskonto/)).toBeInTheDocument();
  });

  const proposal = (actionId: string) => ({ actionId, actionTool: 'create_bank_account', payload: { iban: IBAN.replace(/ /g, ''), name: 'Konto', ledgerAccountId: 'acc_1020' } });

  it('a refused proposal does not come back with an answer already under way, and the next one stands whole', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let list: unknown[] = [proposal('aa_1')];
    let hold: ((r: RestResponse) => void) | null = null;
    let holding = false;
    show({
      companies: [WS],
      step: 'start_bank',
      canned: {
        delivery_status: () => status(seen()),
        list_drafted_actions: () => {
          if (!holding) return ok({ actions: list });
          holding = false;
          return new Promise<RestResponse>((resolve) => {
            hold = resolve;
          });
        },
        reject_drafted_action: ok({ actionId: 'aa_1', status: 'rejected' }),
      },
    });
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    holding = true;
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(hold).not.toBeNull();
    fireEvent.click(press(/^Ablehnen/));
    await waitFor(() => expect(screen.queryByText(/Vorschlag vom Agenten/)).toBeNull());
    await act(async () => {
      hold!(ok({ actions: [proposal('aa_1')] }));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.queryByText(/Vorschlag vom Agenten/)).toBeNull();
    list = [proposal('aa_2')];
    await act(() => vi.advanceTimersByTimeAsync(3100));
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    expect(press('Anlegen')).toBeInTheDocument();
  });

  it('an IBAN taken off is entered again in an empty field, and one that is taken is said in words', async () => {
    let answer: RestResponse = ok({ bankAccountId: 'ba_1' });
    const s = show({ companies: [WS], step: 'start_bank', canned: { create_bank_account: () => answer } });
    const enter = async (): Promise<void> => {
      expect(await screen.findByLabelText('IBAN')).toHaveValue('');
      await s.user.type(screen.getByLabelText('IBAN'), IBAN);
      await s.user.click(press('Hinzufügen'));
    };
    await enter();
    await s.user.click(await screen.findByRole('button', { name: /^Entfernen/ }));
    await enter();
    await s.user.click(await screen.findByRole('button', { name: /^Entfernen/ }));
    expect(s.of('create_bank_account')).toHaveLength(2);
    answer = { status: 422, body: { ok: false, error: 'duplicate_iban', archived: true } };
    await enter();
    expect(await screen.findByRole('alert')).toHaveTextContent('Diese IBAN gehört zu einem archivierten Bankkonto. Auf der Seite Bankkonten holst du es zurück.');
    answer = reject('duplicate_iban');
    await s.user.click(press('Hinzufügen'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Diese IBAN gibt es in dieser Firma schon.'));
  });

  it('after a yes and «Rückgängig» the next proposal is decided here again', async () => {
    let list = [proposal('aa_1')];
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: {
        delivery_status: () => status(seen()),
        list_drafted_actions: () => ok({ actions: list }),
        approve_drafted_action: () => {
          list = [proposal('aa_2')];
          return ok({ result: { ok: true, bankAccountId: 'ba_7' } });
        },
      },
    });
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    await s.user.click(press('Anlegen'));
    await waitFor(() => expect(at()).toBe('Fertig'));
    await s.user.click(press('Rückgängig'));
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    await s.user.click(press('Anlegen'));
    await waitFor(() => expect(s.of('approve_drafted_action').map((c) => c.input.actionId)).toEqual(['aa_1', 'aa_2']));
  });

  it('back on «Firma» the company that stands is named, with one way on', async () => {
    const s = show({ companies: [WS], step: 'start_data' });
    await s.user.click(await screen.findByRole('button', { name: 'Zurück' }));
    expect(screen.getByRole('heading', { level: 1, name: WS.name })).toBeInTheDocument();
    expect(screen.queryByText('Ein weiteres Hauptbuch anlegen')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verbinden' })).toBeNull();
    expect(screen.queryByText(/Wie heisst deine Firma/)).toBeNull();
    expect(press('Weiter')).toBeInTheDocument();
  });

  it('a refusal of the engine is said in words and the proposal stays', async () => {
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: { delivery_status: status(seen()), list_drafted_actions: ok({ actions: [proposal('aa_1')] }), reject_drafted_action: reject('permission_denied', 403), approve_drafted_action: reject('already_rejected', 409) },
    });
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    await s.user.click(press(/^Ablehnen/));
    expect(await screen.findByRole('alert')).toHaveTextContent('Dir fehlt das nötige Recht für diese Aktion. Es wurde nichts geändert.');
    expect(screen.getByText('Konto · CHF · 1020 Bankkonto')).toBeInTheDocument();
    await s.user.click(press('Anlegen'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Dieser Vorschlag ist inzwischen entschieden.'));
    expect(at()).toBe('Bank');
  });

  it('who may not decide proposals reads it, with neither button', async () => {
    show({ can: (c) => c !== 'manage_agent_dial', companies: [WS], step: 'start_bank', canned: { delivery_status: status(seen()), list_drafted_actions: ok({ actions: [proposal('aa_1')] }) } });
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    expect(press('Ansehen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Anlegen' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Ablehnen/ })).toBeNull();
  });

  it('a proposal that says more than the line shows is looked at, never approved here; a QR-IBAN is named', async () => {
    const qr = 'CH4431999123000889012';
    const draft = (payload: Record<string, unknown>) => ok({ actions: [{ actionId: 'aa_1', actionTool: 'create_bank_account', payload: { iban: qr, name: 'Konto', currency: 'EUR', ledgerAccountId: 'acc_1020', ...payload } }] });
    const s = show({ companies: [WS], step: 'start_bank', canned: { delivery_status: status(seen()), list_drafted_actions: draft({ openingBalance: 5 }) } });
    expect(await screen.findByText('Konto · EUR · 1020 Bankkonto · nur Eingänge (QR-IBAN)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Anlegen' })).toBeNull();
    await s.user.click(press('Ansehen'));
    expect(await screen.findByText(/^Seite \/agent/)).toBeInTheDocument();
    s.unmount();
    show({ companies: [WS], step: 'start_bank', canned: { delivery_status: status(seen()), list_drafted_actions: draft({ ledgerAccountId: 'acc_fremd' }) } });
    await screen.findByText(/^Konto · EUR/);
    expect(screen.queryByRole('button', { name: 'Anlegen' })).toBeNull();
  });

  it('a second proposal that takes the place of the shown one is never approved by the same press', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let id = 'aa_1';
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: {
        delivery_status: () => status(seen()),
        list_drafted_actions: () => ok({ actions: [{ actionId: id, actionTool: 'create_bank_account', payload: { iban: IBAN.replace(/ /g, ''), name: 'Konto', ledgerAccountId: 'acc_1020' } }] }),
      },
    });
    // The line itself: the company form of the step before has an «Anlegen» too.
    await screen.findByText('Konto · CHF · 1020 Bankkonto');
    expect(press('Anlegen')).toBeInTheDocument();
    id = 'aa_2';
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(await screen.findByRole('button', { name: 'Ansehen' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Anlegen' })).toBeNull();
    expect(s.of('approve_drafted_action')).toHaveLength(0);
  });

  it('a bank account with something on it stays, by «Rückgängig» and by the cross of the step', async () => {
    const made = [{ verb: 'create_bank_account', workspaceId: 'ws_1', ref: 'ba_7', at: '2026-12-23T10:00:00.000Z' }];
    const s = show({
      companies: [WS],
      step: 'start_bank',
      canned: { delivery_status: status(seen(made)), get_bank_account: ok({ bankAccount: { id: 'ba_7', iban: IBAN.replace(/ /g, '') } }), archive_bank_account: reject('bank_account_not_empty', 409) },
    });
    await screen.findByText(`Vom Agenten angelegt: Bankkonto ${IBAN}`);
    await waitFor(() => expect(at()).toBe('Fertig'));
    await s.user.click(press('Rückgängig'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Auf diesem Bankkonto ist schon etwas.');
    expect(at()).toBe('Fertig');
    await s.user.click(press('Zurück'));
    await s.user.click(await screen.findByRole('button', { name: /^Entfernen/ }));
    await waitFor(() => expect(s.of('archive_bank_account')).toHaveLength(2));
    expect(s.of('archive_bank_account').every((c) => c.input.onlyIfEmpty === true)).toBe(true);
    expect(screen.getAllByText(IBAN).length).toBeGreaterThan(0);
  });

  it('what the agent made before this page opened is no news', async () => {
    show({ canned: { delivery_status: status(seen([{ verb: 'create_workspace', workspaceId: 'ws_9', ref: 'ws_9', at: '2026-12-23T10:00:00.000Z' }])) } });
    await screen.findByText('Claude verbunden');
    expect(screen.queryByText(/Vom Agenten angelegt/)).toBeNull();
    expect(at()).toBe('Firma');
  });
});

describe('what counts as brought', () => {
  const file = (dataClasses: string[], problem: string | null = null) => ({ fileId: 'f', filename: 'a.csv', dataClasses, rowCount: 2, problem });
  const brought = (files: ReturnType<typeof file>[]) => ({ source: 'program' as const, program: 'banana_tsv', files });
  it('is whole only when each kind has a file that names it', () => {
    const reads = ['chart_of_accounts', 'opening_balances'];
    expect(dataWhole(brought([file([])]), reads)).toBe(false);
    expect(dataWhole(brought([file(['chart_of_accounts'])]), reads)).toBe(false);
    expect(dataWhole(brought([file(['chart_of_accounts']), file(['opening_balances'], 'corrupt')]), reads)).toBe(false);
    expect(dataWhole(brought([file(['chart_of_accounts']), file(['opening_balances'])]), reads)).toBe(true);
  });
  it('an IBAN holds by its check digits, Swiss or Liechtenstein', () => {
    expect(ibanHolds(IBAN)).toBe(true);
    expect(ibanHolds('LI21 0881 0000 2324 013A A')).toBe(true);
    expect(ibanHolds('CH93 0076 2011 6238 5295 8')).toBe(false);
    expect(ibanHolds('DE89 3704 0044 0532 0130 00')).toBe(false);
  });
});
