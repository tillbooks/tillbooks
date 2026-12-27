/**
 * The Einrichten page (owner pick of 02.12.2026, option A, with C as the `setup.hub_layout = goals` setting), driven
 * by a synthetic `setup_status` (Atelier Feldmann GmbH, invented):
 *
 *  E1  Das geht is one line, ready first, a missing outcome with the bare count of its open steps, no unreachable goal; it folds.
 *  E2  The areas fold ("x of y", a chevron), the suggested step's area opens by default; the MWST row is the last of
 *      Buchhaltung, asks its question on the row with an empty "choose" (nothing preselected).
 *  E2b An open step says what it unlocks ("→ Send invoices"); done and default share one glyph; the open-page icon.
 *  E2c An agent's question opens its step by itself: the question, Later, and the field to answer it.
 *  E2e By default the first unfinished group opens (hub judge r4); `setup.suggest_next = on` opens the suggested step's.
 *  E2d A step the seat may not read (critic S1, `locked`) shows dimmed: the dash, its reason on hover, no panel.
 *  E3  The agent's answers are ONE proposal ("Sales: Services"), confirmed with one click per Vorschlag; the proposed
 *      answer shows in Dein Betrieb, marked as proposed, not chosen.
 *  E4  "Not needed" writes `setup.skipped_steps` through `settings_set`.
 *  E5  The goals layout: "Still missing", "Further steps" (MWST at its end), then "Already works".
 *  E6  The Übersicht row follows `setup.overview_row` and links to the next step.
 *  E7  Dein Betrieb: compact rows, the kind of business first, an open question reads "choose"; a blank book asks
 *      for its kind of business (E7b).
 */
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore, type PrefValue } from '../../lib/prefs';
import { Einrichten } from './Einrichten';
import { EinrichtenRow } from './EinrichtenRow';
import type { SetupStatusView, StepView } from './model';
import listAccounts from '../Accounts/list-accounts.fixture.json';

type Call = { action: string; input: Record<string, unknown> };

const tx = (de: string, en: string) => ({ 'de-CH': de, en });

function step(id: string, area: string, en: string, state: StepView['state'], over: Partial<StepView> = {}): StepView {
  return {
    id,
    area,
    label: tx(en, en),
    state,
    evidence: null,
    skipped: false,
    needs: [],
    unlocks: [],
    kind: 'link',
    fields: [],
    missing: [],
    how: { verb: null, route: '/somewhere', agent: 'may_do' },
    note: null,
    fromMigration: false,
    values: {},
    ...over,
  };
}

function statusFixture(over: Partial<SetupStatusView> = {}): SetupStatusView {
  return {
    book: { betriebsart: 'dienstleistung', source: 'fresh', mover: false, areas: [], vatRegistered: false },
    outcomes: [
      { id: 'invoice', label: tx('Rechnungen stellen', 'Send invoices'), state: 'missing', needs: ['F1', 'F2'], missing: ['F2'] },
      { id: 'backup', label: tx('Gesichert', 'Backed up'), state: 'ready', needs: ['S1'], missing: [] },
      { id: 'ebill', label: tx('eBill', 'eBill'), state: 'unavailable', needs: ['V8'], missing: ['V8'] },
    ],
    areas: [
      { id: 'firma', label: tx('Firma', 'Company'), done: 1, of: 2, open: 1 },
      { id: 'buchhaltung', label: tx('Buchhaltung', 'Accounting'), done: 1, of: 2, open: 1 },
      { id: 'sicherheit', label: tx('Sicherheit', 'Safety'), done: 1, of: 1, open: 0 },
    ],
    steps: [
      step('F1', 'firma', 'Name and kind of business', 'default'),
      step('F2', 'firma', 'Address', 'open', { unlocks: ['invoice'] }),
      step('B1', 'buchhaltung', 'Fiscal year', 'default'),
      step('B7', 'buchhaltung', 'VAT', 'open', { kind: 'question', how: { verb: 'settings_set', route: '/vat', agent: 'person_only' } }),
      step('S1', 'sicherheit', 'Backup', 'done'),
      step('V8', 'verkauf', 'eBill', 'unavailable'),
    ],
    questions: [
      {
        key: 'setup.vat_liable',
        label: tx('MWST-pflichtig?', 'Liable for VAT?'),
        answers: [
          { value: 'yes', label: tx('Ja', 'Yes') },
          { value: 'no', label: tx('Nein', 'No') },
        ],
        multi: false,
        none: null,
        value: 'unanswered',
        state: 'open',
        suggested: null,
        agent: 'person_only',
        parent: null,
        shown: true,
      },
      {
        key: 'setup.sells',
        label: tx('Was verkaufst du?', 'What do you sell?'),
        answers: [
          { value: 'services', label: tx('Dienstleistungen', 'Services') },
          { value: 'goods', label: tx('Waren', 'Goods') },
        ],
        multi: false,
        none: null,
        value: 'unanswered',
        state: 'open',
        suggested: null,
        agent: 'proposal',
        parent: null,
        shown: true,
      },
    ],
    asked: [],
    proposals: [],
    next: 'F2',
    openCount: 2,
    ...over,
  };
}

function makeClient(status: SetupStatusView, calls: Call[] = []): TillClient {
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    if (action === 'setup_status') return { status: 200, body: { ok: true, ...status } } as RestResponse;
    return { status: 200, body: { ok: true } } as RestResponse;
  };
  return new TillClient(transport);
}

function prefs(seed: Record<string, PrefValue> = {}): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(seed)) store.seed(key, value);
  return store;
}

function renderPage(ui: React.ReactElement, client: TillClient, seed: Record<string, PrefValue> = {}, at = '/einrichten') {
  return render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <WorkspaceProvider initialId="ws_feldmann">
          <PrefsProvider store={prefs(seed)}>
            <MemoryRouter initialEntries={[at]}>
              <Routes>
                <Route path="*" element={ui} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const areaRow = (id: string) => document.querySelector(`[data-area="${id}"]`) as HTMLElement;
const stepRow = (id: string) => document.querySelector(`[data-step="${id}"]`) as HTMLElement;

describe('Einrichten', () => {
  it('start-1: refused, it shows the padlock and no red banner; any other failure keeps the banner', async () => {
    const refusing = (error: string, status: number): TillClient =>
      new TillClient(async (action) =>
        action === 'setup_status' ? ({ status, body: { ok: false, error, capability: 'read_master_data' } } as unknown as RestResponse) : ({ status: 200, body: { ok: true } } as RestResponse),
      );
    const first = renderPage(<Einrichten />, refusing('permission_denied', 403));
    expect(await screen.findByRole('heading', { name: 'No access' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    first.unmount();
    renderPage(<Einrichten />, refusing('invalid_input', 422));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No access' })).toBeNull();
  });

  it('E1: Das geht is one line, ready first, a missing outcome with its bare count; it folds', async () => {
    renderPage(<Einrichten />, makeClient(statusFixture()));
    const strip = await screen.findByRole('region', { name: /What works/ });
    const chips = [...strip.querySelectorAll('.ein-strip-line [data-outcome]')];
    // A goal TILL cannot reach yet (ebill) is no goal in the strip either: the strip counts what the goals view lists.
    expect(chips.map((c) => c.getAttribute('data-outcome'))).toEqual(['backup', 'invoice']);
    expect(strip.getAttribute('aria-label')).toBe('What works 1 of 2');
    expect(chips[1]!.querySelector('.ein-chip-count')?.textContent).toBe('1');
    expect(strip.textContent).not.toMatch(/open/);
    const fold = strip.querySelector('.ein-strip-fold') as HTMLElement;
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(fold);
    expect(strip).toHaveAttribute('data-expanded', 'true');
  });

  it('E2: the areas fold with "x of y", the suggested step opens its area, MWST asks on its row and starts empty', async () => {
    renderPage(<Einrichten />, makeClient(statusFixture()));
    await screen.findByRole('region', { name: /What works/ });
    expect(within(areaRow('firma')).getByText('1 of 2')).toBeInTheDocument();
    expect(within(areaRow('firma')).getByRole('button', { name: /Company/ })).toHaveAttribute('aria-expanded', 'true');
    expect(within(areaRow('buchhaltung')).getByRole('button', { name: /Accounting/ })).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(within(areaRow('buchhaltung')).getByRole('button', { name: /Accounting/ }));
    const steps = [...areaRow('buchhaltung').querySelectorAll('[data-step]')].map((li) => li.getAttribute('data-step'));
    expect(steps[steps.length - 1]).toBe('B7');
    expect(stepRow('B7').textContent).toContain('Liable for VAT?');
    const vat = within(stepRow('B7')).getByRole('combobox', { name: 'Liable for VAT?' });
    expect(vat.textContent).toContain('choose');
    expect(vat.textContent).not.toMatch(/Yes|No/);
  });

  it('E2b: an open step says what it unlocks; done and default share one glyph; the page icon opens', async () => {
    renderPage(<Einrichten />, makeClient(statusFixture()));
    await screen.findByRole('region', { name: /What works/ });
    expect(stepRow('F2').querySelector('.ein-step-cue')?.textContent).toMatch(/Send invoices/);
    expect(stepRow('F1').querySelector('.ein-glyph--ok')).not.toBeNull();
    expect(stepRow('F1').querySelector('.ein-step-cue')).toBeNull();
    expect(within(stepRow('F1')).getByRole('button', { name: 'Öffnen' })).toBeInTheDocument();
  });

  it('E2e: the first unfinished group opens by default; suggest_next = on opens the suggested step group', async () => {
    const status = statusFixture({ next: 'B7' });
    const { unmount } = renderPage(<Einrichten />, makeClient(status));
    await screen.findByRole('region', { name: /What works/ });
    expect(within(areaRow('firma')).getByRole('button', { name: /Company/ })).toHaveAttribute('aria-expanded', 'true');
    expect(within(areaRow('buchhaltung')).getByRole('button', { name: /Accounting/ })).toHaveAttribute('aria-expanded', 'false');
    unmount();
    renderPage(<Einrichten />, makeClient(status), { 'setup.suggest_next': 'on' });
    await screen.findByRole('region', { name: /What works/ });
    expect(within(areaRow('buchhaltung')).getByRole('button', { name: /Accounting/ })).toHaveAttribute('aria-expanded', 'true');
    expect(within(areaRow('firma')).getByRole('button', { name: /Company/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('E2d: a locked step shows dimmed with its reason on hover, and opens nothing', async () => {
    const base = statusFixture();
    const status = statusFixture({ steps: base.steps.map((s) => (s.id === 'F1' ? { ...s, state: 'locked' as const } : s)) });
    renderPage(<Einrichten />, makeClient(status));
    await screen.findByRole('region', { name: /What works/ });
    const row = stepRow('F1');
    expect(row).toHaveAttribute('data-state', 'locked');
    expect(within(row).getByRole('img', { name: 'You lack the read right for this' })).toBeInTheDocument();
    expect(row.querySelector('.ein-glyph--ok, .ein-glyph--open')).toBeNull();
    expect(row.querySelector('.ein-step-go')).toBeDisabled();
    expect(within(row).queryByRole('button', { name: 'Öffnen' })).toBeNull();
  });

  it('E2c: an agent question opens its step: the question, Later and the field', async () => {
    const base = statusFixture();
    const status = statusFixture({
      steps: base.steps.map((s) =>
        s.id === 'F2' ? { ...s, kind: 'fields' as const, fields: [{ field: 'street', label: tx('Strasse', 'Street'), ask: tx('Strasse?', 'Street?') }] } : s,
      ),
      asked: [{ taskId: 't1', stepId: 'F2', title: 'Where is the office?', status: 'open', assigneeUserId: 'u1', createdByUserId: 'agent', createdAt: '2026-12-02T08:00:00Z' }],
    });
    renderPage(<Einrichten />, makeClient(status));
    await screen.findByRole('region', { name: /What works/ });
    expect(within(stepRow('F2')).getByText('Where is the office?')).toBeInTheDocument();
    expect(within(stepRow('F2')).getByLabelText('Street')).toBeInTheDocument();
    expect(document.querySelector('.ein-asked-pill')?.textContent).toContain('1 question');
    await userEvent.click(within(stepRow('F2')).getByRole('button', { name: 'Later' }));
    expect(within(stepRow('F2')).queryByText('Where is the office?')).toBeNull();
  });

  const theirs = { street: 'Hafenweg', buildingNo: '1', zip: '4057', town: 'Basel', country: 'CH' };
  const settled = () => act(() => new Promise((done) => setTimeout(done, 650)));
  /** F2 open with Liechtenstein stored; the first address sent is refused because somebody stored theirs. */
  async function f2(sent: Record<string, unknown>[], refusals = 1) {
    const base = statusFixture();
    const named = ['street', 'buildingNo', 'zip', 'town'].map((field) => ({ field, label: tx(field, field), ask: tx(field, field) }));
    const status = statusFixture({
      steps: base.steps.map((s) => (s.id === 'F2' ? { ...s, kind: 'fields' as const, fields: named, values: { country: 'LI' }, addressVersion: 'v1' } : s)),
      asked: [{ taskId: 't1', stepId: 'F2', title: 'Where?', status: 'open', assigneeUserId: 'u1', createdByUserId: 'agent', createdAt: '2026-12-02T08:00:00Z' }],
    });
    const client = new TillClient(async (action, input) => {
      if (action === 'setup_status') return { status: 200, body: { ok: true, ...status } } as RestResponse;
      if (action !== 'set_creditor_profile') return { status: 200, body: { ok: true } } as RestResponse;
      sent.push(input);
      return sent.length <= refusals
        ? ({ status: 409, body: { ok: false, error: 'address_changed_since', current: { address: theirs, version: `v${sent.length + 1}`, at: null, by: null } } } as unknown as RestResponse)
        : ({ status: 200, body: { ok: true, addressVersion: 'v9' } } as RestResponse);
    });
    renderPage(<Einrichten />, client);
    await screen.findByRole('region', { name: /What works/ });
    const row = within(stepRow('F2'));
    for (const [field, value] of [['street', 'Seegasse'], ['buildingNo', '2'], ['zip', '9490'], ['town', 'Vaduz']] as const) await userEvent.type(row.getByLabelText(field), value);
    return row;
  }

  it('F2 sends the address against the version it showed; one stored meanwhile stands whole beside it, and only a choice goes on', async () => {
    const sent: Record<string, unknown>[] = [];
    const row = await f2(sent, 2);
    expect(row.getByRole('combobox', { name: 'Country' })).toHaveTextContent('Liechtenstein');
    await userEvent.dblClick(row.getByRole('button', { name: 'Save' }));
    const mine = { street: 'Seegasse', buildingNo: '2', zip: '9490', town: 'Vaduz', country: 'LI' };
    expect(await row.findByText('Hafenweg 1, 4057 Basel, Switzerland')).toBeInTheDocument();
    expect(row.getByText('Seegasse 2, 9490 Vaduz, Liechtenstein')).toBeInTheDocument();
    expect(row.getByLabelText('street')).toHaveValue('Seegasse');
    // Neither Enter in a field nor a press on its way chooses.
    await userEvent.type(row.getByLabelText('town'), '{Enter}');
    await userEvent.click(row.getByRole('button', { name: 'Take yours' }));
    expect(sent).toMatchObject([{ address: mine, seen: 'v1' }]);
    await settled();
    await userEvent.click(row.getByRole('button', { name: 'Take yours' }));
    expect(sent[1]).toMatchObject({ address: mine, seen: 'v2' });
    // Refused again: a new question, which has to stand for a moment of its own.
    await userEvent.click(row.getByRole('button', { name: 'Take yours' }));
    expect(sent).toHaveLength(2);
    await settled();
    await userEvent.click(row.getByRole('button', { name: 'Take yours' }));
    expect(sent[2]).toMatchObject({ address: mine, seen: 'v3' });
    await userEvent.click(await row.findByRole('button', { name: 'Save' }));
    expect(sent[3]).toMatchObject({ address: mine, seen: 'v9' });
  });

  it('F2 names the part that is missing and sends nothing', async () => {
    const sent: Record<string, unknown>[] = [];
    const row = await f2(sent, 0);
    await userEvent.clear(row.getByLabelText('buildingNo'));
    await userEvent.clear(row.getByLabelText('town'));
    await userEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(row.getByRole('alert')).toHaveTextContent('still missing: Town');
    expect(sent).toEqual([]);
    // A house number may be missing, it is not asked for again.
    await userEvent.type(row.getByLabelText('town'), 'Vaduz');
    await userEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(sent).toHaveLength(1);
    expect(row.queryByRole('alert')).toBeNull();
  });

  it('F2: the stored one can be left, and nothing is sent', async () => {
    const sent: Record<string, unknown>[] = [];
    const row = await f2(sent);
    await userEvent.click(row.getByRole('button', { name: 'Save' }));
    await row.findByText('Hafenweg 1, 4057 Basel, Switzerland');
    await settled();
    await userEvent.click(row.getByRole('button', { name: 'Keep the saved one' }));
    expect(row.getByLabelText('street')).toHaveValue('Hafenweg');
    expect(sent).toHaveLength(1);
  });

  describe('E2f: the Bankkonto step', () => {
    const field = (id: string, en: string) => ({ field: id, label: tx(en, en), ask: tx(en, en) });
    const bank = (values: Record<string, string>) => {
      const base = statusFixture();
      return statusFixture({
        steps: base.steps.map((s) =>
          s.id === 'F2' ? step('Z1', 'firma', 'Bank account', 'open', { kind: 'fields', values, fields: [field('name', 'Name'), field('iban', 'IBAN'), field('ledgerAccountId', 'Linked account')] }) : s,
        ),
        next: 'Z1',
      });
    };
    const chart = (number: string, id: string) => ({ ...listAccounts.accounts.find((a) => a.number === number), id });
    const client = (status: SetupStatusView, calls: Call[]) =>
      new TillClient(async (action, input) => {
        calls.push({ action, input: input as Record<string, unknown> });
        if (action === 'setup_status') return { status: 200, body: { ok: true, ...status } } as RestResponse;
        if (action === 'list_accounts')
          return { status: 200, body: { ok: true, accounts: [chart('1020', 'a1020'), { ...chart('1020', 'a1021'), number: '1021', name: 'Sparkonto' }, chart('1100', 'a1100')] } } as RestResponse;
        if (action === 'list_money_accounts') return { status: 200, body: { ok: true, rule: 'registered', accounts: [] } } as RestResponse;
        return { status: 200, body: { ok: true, bankAccountId: 'b1' } } as RestResponse;
      });
    const open = async () => {
      await screen.findByRole('region', { name: /What works/ });
      await userEvent.click(within(stepRow('Z1')).getByRole('button', { name: /^Bank account/ }));
      return within(stepRow('Z1')).findByRole('combobox', { name: 'Linked account' });
    };
    const typeIn = async () => {
      await userEvent.type(within(stepRow('Z1')).getByLabelText('Name'), 'Geschäftskonto');
      await userEvent.type(within(stepRow('Z1')).getByLabelText('IBAN'), 'CH9300762011623852957');
    };

    it('shows the proposed account filled, offers the money accounts only, and saves the one picked', async () => {
      const calls: Call[] = [];
      renderPage(<Einrichten />, client(bank({ ledgerAccountId: 'a1020' }), calls));
      const picker = await open();
      expect(picker).toHaveTextContent('1020 Bankkonto');
      await userEvent.click(picker);
      expect(screen.queryByRole('option', { name: /1100/ })).toBeNull();
      await userEvent.click(screen.getByRole('option', { name: /1021 Sparkonto/ }));
      await typeIn();
      await userEvent.click(within(stepRow('Z1')).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(calls.find((c) => c.action === 'create_bank_account')?.input).toMatchObject({ name: 'Geschäftskonto', ledgerAccountId: 'a1021' }));
      // Empty for the next one: a second click would only answer "this IBAN exists".
      await waitFor(() => expect(within(stepRow('Z1')).getByLabelText('IBAN')).toHaveValue(''));
    });

    it('without a proposal it asks for the account before the engine is called', async () => {
      const calls: Call[] = [];
      renderPage(<Einrichten />, client(bank({}), calls));
      expect(await open()).toHaveTextContent(/pick|choose|select/i);
      await typeIn();
      await userEvent.click(within(stepRow('Z1')).getByRole('button', { name: 'Save' }));
      expect(await within(stepRow('Z1')).findByRole('alert')).toBeInTheDocument();
      expect(calls.some((c) => c.action === 'create_bank_account')).toBe(false);
    });
  });

  it.each([
    ['F2', 'set_creditor_profile', { error: 'invalid_postcode', field: 'address.zip', zip: '800', country: 'CH' }, 'A postcode in Switzerland and Liechtenstein has four digits.'],
    ['F3', 'update_company_profile', { error: 'invalid_uid', reason: 'check_digit' }, 'The last digit of the number does not fit the first eight'],
    ['F3', 'update_company_profile', { error: 'invalid_uid' }, 'A UID reads CHE-000.000.000.'],
  ] as const)('E2f: %s says in words why %s refused %o', async (id, verb, refusal, words) => {
    const fields = (id === 'F2' ? ['street', 'buildingNo', 'zip', 'town'] : ['uid']).map((field) => ({ field, label: tx(field, field), ask: tx(field, field) }));
    const base = statusFixture();
    const status = statusFixture({
      steps: [...base.steps.filter((s) => s.id !== id), step(id, 'firma', 'Step', 'open', { kind: 'fields', fields, values: { country: 'CH' } } as Partial<StepView>)],
      asked: [{ taskId: 't1', stepId: id, title: 'Where?', status: 'open', assigneeUserId: 'u1', createdByUserId: 'agent', createdAt: '2026-12-02T08:00:00Z' }],
    } as Partial<SetupStatusView>);
    renderPage(
      <Einrichten />,
      new TillClient(async (action) =>
        (action === 'setup_status' ? { status: 200, body: { ok: true, ...status } } : action === verb ? { status: 422, body: { ok: false, ...refusal } } : { status: 200, body: { ok: true } }) as RestResponse,
      ),
    );
    await screen.findByRole('region', { name: /What works/ });
    const row = within(stepRow(id));
    for (const { field } of fields) await userEvent.type(row.getByLabelText(field), '800');
    await userEvent.click(row.getByRole('button', { name: 'Save' }));
    expect(await row.findByRole('alert')).toHaveTextContent(words);
  });

  it('E3: the agent answers are one marked proposal, confirmed with one click', async () => {
    const calls: Call[] = [];
    const status = statusFixture({
      proposals: [{ actionId: 'act_1', key: 'setup.sells', value: 'services', actor: 'agent', createdAt: '2026-12-02T08:00:00Z' }],
    });
    renderPage(<Einrichten />, makeClient(status, calls));
    const proposal = await screen.findByRole('region', { name: '1 answer from the agent' });
    expect(proposal.textContent).toContain('Sales: Services');
    const row = document.querySelector('.ein-question[data-key="setup.sells"]') as HTMLElement;
    expect(row).toHaveAttribute('data-state', 'proposed');
    expect(row.textContent).toContain('Services');
    await userEvent.click(within(proposal).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(calls.filter((c) => c.action === 'approve_drafted_action').map((c) => c.input.actionId)).toEqual(['act_1']);
    });
  });

  it('E4: Not needed writes setup.skipped_steps through settings_set', async () => {
    const calls: Call[] = [];
    renderPage(<Einrichten />, makeClient(statusFixture(), calls));
    await screen.findByRole('region', { name: /What works/ });
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Address' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Not needed' }));
    await waitFor(() => {
      const write = calls.find((c) => c.action === 'settings_set');
      expect(write?.input).toMatchObject({ workspaceId: 'ws_feldmann', key: 'setup.skipped_steps', value: 'F2' });
    });
  });

  it('E5: the goals layout: still missing, further steps (MWST last), then already works', async () => {
    renderPage(<Einrichten />, makeClient(statusFixture()), { 'setup.hub_layout': 'goals' });
    const goals = await screen.findByRole('group', { name: 'Goals' });
    expect(screen.queryByRole('region', { name: /What works/ })).toBeNull();
    const rows = [...goals.querySelectorAll('[data-area]')].map((li) => li.getAttribute('data-area'));
    // eBill cannot be reached yet: no goal, not counted; its step waits under Further steps.
    expect(rows).toEqual(['invoice', 'more', 'backup']);
    expect(within(goals).getByRole('heading', { name: 'Still missing' }).parentElement?.textContent).toContain('1');
    expect(within(goals).getByRole('heading', { name: 'Still missing' })).toBeInTheDocument();
    expect(within(goals).getByRole('heading', { name: 'Already works' })).toBeInTheDocument();
    await userEvent.click(within(areaRow('more')).getByRole('button', { name: /Further steps/ }));
    const more = [...areaRow('more').querySelectorAll('[data-step]')].map((li) => li.getAttribute('data-step'));
    expect(more).toEqual(['B1', 'V8', 'B7']);
    await userEvent.click(within(areaRow('invoice')).getByRole('button', { name: /Send invoices/ }));
    const invoice = [...areaRow('invoice').querySelectorAll('[data-step]')].map((li) => li.getAttribute('data-step'));
    expect(invoice).toEqual(['F1', 'F2']);
  });

  it('E7: Dein Betrieb: the kind of business first, an open question reads choose, no MWST', async () => {
    renderPage(<Einrichten />, makeClient(statusFixture()));
    await screen.findByRole('region', { name: /What works/ });
    const card = screen.getByRole('region', { name: 'Your business' });
    const kind = card.querySelector('[data-key="betriebsart"]') as HTMLElement;
    expect(kind.textContent).toContain('What kind of business?');
    expect(kind.textContent).toContain('Services');
    const sells = card.querySelector('[data-key="setup.sells"]') as HTMLElement;
    expect(sells).toHaveAttribute('data-state', 'open');
    expect(within(sells).getByRole('combobox').textContent).toContain('choose');
    expect(card.querySelector('[data-key="setup.vat_liable"]')).toBeNull();
  });

  it('E7b: a blank book asks for its kind of business ("choose"), never names the defaults "Own choice"', async () => {
    const book = { betriebsart: null, betriebsartChosen: false, source: 'fresh', mover: false, areas: [], vatRegistered: false };
    renderPage(<Einrichten />, makeClient(statusFixture({ book })));
    await screen.findByRole('region', { name: /What works/ });
    const kind = screen.getByRole('region', { name: 'Your business' }).querySelector('[data-key="betriebsart"]') as HTMLElement;
    expect(kind).toHaveAttribute('data-state', 'open');
    expect(kind.textContent).not.toContain('Own choice');
    // Hub judge r5: the Betriebsart row counts among the open ones (the fixture has one open question, setup.sells).
    expect(screen.getByRole('region', { name: 'Your business' }).querySelector('.ein-card-count')?.textContent).toBe('2 open');
    const pick = within(kind).getByRole('combobox', { name: 'What kind of business?' });
    expect(pick.textContent).toContain('choose');
  });

  it('E7c: the kind of business is picked in place: the person\'s pick applies its standard package, no page jump', async () => {
    const book = { betriebsart: null, betriebsartChosen: false, source: 'fresh', mover: false, areas: [], vatRegistered: false };
    const calls: Call[] = [];
    const pkg = { meta: { id: 'betriebsart_handel' } };
    const transport: Transport = async (action, input) => {
      calls.push({ action, input: input as Record<string, unknown> });
      if (action === 'setup_status') return { status: 200, body: { ok: true, ...statusFixture({ book }) } } as RestResponse;
      if (action === 'config_standards') return { status: 200, body: { ok: true, standards: [{ meta: { id: 'betriebsart_dienstleistung' } }, pkg] } } as RestResponse;
      if (action === 'config_diff') return { status: 200, body: { ok: true, previewSha256: 'sha-preview' } } as RestResponse;
      return { status: 200, body: { ok: true } } as RestResponse;
    };
    renderPage(<Einrichten />, new TillClient(transport));
    await screen.findByRole('region', { name: /What works/ });
    const kind = screen.getByRole('region', { name: 'Your business' }).querySelector('[data-key="betriebsart"]') as HTMLElement;
    await userEvent.click(within(kind).getByRole('combobox', { name: 'What kind of business?' }));
    await screen.findByRole('option', { name: 'Trade' });
    // Hub judge r5: no option is highlighted before a hover or an arrow key, so nothing reads as preselected.
    expect(document.querySelector('[role="option"][data-active]')).toBeNull();
    await userEvent.click(await screen.findByRole('option', { name: 'Trade' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'config_apply')).toBe(true));
    const apply = calls.find((c) => c.action === 'config_apply')!;
    expect(apply.input.package).toEqual(pkg);
    expect(apply.input.expectPreviewSha256).toBe('sha-preview');
    expect(window.location.pathname).not.toBe('/settings/bereiche');
    expect(screen.getByRole('region', { name: 'Your business' })).toBeInTheDocument();
  });

  it('E6: the Übersicht row shows while something is open, links to the next step, and follows its setting', async () => {
    const { unmount } = renderPage(<EinrichtenRow workspaceId="ws_feldmann" />, makeClient(statusFixture()), {}, '/overview');
    const row = await screen.findByTestId('einrichten-row');
    expect(row).toHaveAttribute('href', '/einrichten?area=firma&step=F2');
    expect(row.textContent).toContain('2 open');
    unmount();

    renderPage(<EinrichtenRow workspaceId="ws_feldmann" />, makeClient(statusFixture({ openCount: 0, next: null })), {}, '/overview');
    await waitFor(() => expect(screen.queryByTestId('einrichten-row')).toBeNull());
  });

  it('E6b: setup.overview_row = off hides the row and never reads the status', async () => {
    const calls: Call[] = [];
    renderPage(<EinrichtenRow workspaceId="ws_feldmann" />, makeClient(statusFixture(), calls), { 'setup.overview_row': 'off' }, '/overview');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('einrichten-row')).toBeNull();
    expect(calls.some((c) => c.action === 'setup_status')).toBe(false);
  });
});
